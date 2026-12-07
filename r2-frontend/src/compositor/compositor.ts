/// <reference types="@webgpu/types" />
import type { Camera, FrameOutput } from "neomega-r2-core";
import { createDenoisePass, type AccumulationFilter } from "./denoise.ts";
import type { LayerCamera, SceneLayer } from "./scene-layer.ts";
import { readTexture, rgbaToPNG } from "./readback.ts";
import { createWebSR, type SuperResolution } from "./websr.ts";

export interface PresentOptions {
  denoise?: AccumulationFilter;
  superResolution?: SuperResolution;
  displaySize?: { width: number; height: number };
  layers?: LayerCamera & { readonly items: readonly SceneLayer[] };
}

export interface ExportPNGOptions {
  denoise?: AccumulationFilter;
  superResolution?: SuperResolution;
  saveSuperResolution2x?: boolean;
}

interface PresentSnapshot {
  revision: number;
  width: number;
  height: number;
  denoise: AccumulationFilter;
  model: SuperResolution;
  targetWidth: number;
  targetHeight: number;
  color: GPUTexture;
  depth: GPUTexture | null;
  hasLayers: boolean;
  camX: number;
  camY: number;
  camZ: number;
  yaw: number;
  pitch: number;
  ortho: number | undefined;
  fov: number | undefined;
  aspect: number;
  cssWidth: number;
  cssHeight: number;
  items: readonly SceneLayer[];
  layerRevisions: number[];
}

function sameSnapshot(
  prev: PresentSnapshot | null,
  frame: FrameOutput,
  denoise: AccumulationFilter,
  model: SuperResolution,
  targetSize: { width: number; height: number },
  layers: (LayerCamera & { readonly items: readonly SceneLayer[] }) | undefined,
): boolean {
  if (!prev) return false;
  if (
    prev.revision !== frame.revision ||
    prev.width !== frame.width ||
    prev.height !== frame.height ||
    prev.denoise !== denoise ||
    prev.model !== model ||
    prev.targetWidth !== targetSize.width ||
    prev.targetHeight !== targetSize.height ||
    prev.color !== frame.color ||
    prev.depth !== frame.depth ||
    prev.hasLayers !== !!layers
  )
    return false;
  if (!layers) return true;
  const cam: Camera = layers.camera;
  if (
    prev.camX !== cam.position[0] ||
    prev.camY !== cam.position[1] ||
    prev.camZ !== cam.position[2] ||
    prev.yaw !== cam.yaw ||
    prev.pitch !== cam.pitch ||
    prev.ortho !== cam.ortho ||
    prev.fov !== cam.fov ||
    prev.aspect !== layers.aspect ||
    prev.cssWidth !== layers.cssWidth ||
    prev.cssHeight !== layers.cssHeight ||
    prev.items.length !== layers.items.length
  )
    return false;
  for (let i = 0; i < layers.items.length; i++) {
    if (prev.items[i] !== layers.items[i] || prev.layerRevisions[i] !== layers.items[i].revision) return false;
  }
  return true;
}

const blitShader = `
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vert(@builtin(vertex_index) i: u32) -> V {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(p * 2.0 - 1.0, 0.0, 1.0), vec2f(p.x, 1.0 - p.y));
}
@group(0) @binding(0) var img: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@fragment fn frag(v: V) -> @location(0) vec4f {
  return textureSampleLevel(img, smp, v.uv, 0.0);
}`;

/**
 * [Contract] 1) frame.color/depth 归 r2-core 所有，绑定组按纹理 WeakMap 缓存;
 * 2) readFrame() 与 present() 共用 denoisePass/sr 状态（须串行调用）;
 * 3) 退出前必须在 renderer.dispose() 之前调用 dispose()。
 */
export function createCompositor(device: GPUDevice, canvas: HTMLCanvasElement) {
  const format: GPUTextureFormat = "rgba8unorm";
  const maybeCtx = canvas.getContext("webgpu");
  if (!maybeCtx) throw Error("无法创建 WebGPU 画布");
  const ctx: GPUCanvasContext = maybeCtx;
  ctx.configure({
    device,
    format,
    alphaMode: "opaque",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
  });

  const denoisePass = createDenoisePass(device);
  const depthViews = new WeakMap<GPUTexture, GPUTextureView>();
  const blitModule = device.createShaderModule({ label: "R2 Blit", code: blitShader });
  const blitPipeline = device.createRenderPipeline({
    label: "R2 Blit",
    layout: "auto",
    vertex: { module: blitModule, entryPoint: "vert" },
    fragment: { module: blitModule, entryPoint: "frag", targets: [{ format }] },
  });
  const blitSampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  const blitBinds = new WeakMap<GPUTexture, GPUBindGroup>();

  let sr: ReturnType<typeof createWebSR> | undefined;
  let upscaledSource: GPUTexture | undefined;
  let upscaledKey = "";
  let lastSnapshot: PresentSnapshot | null = null;

  function processFrame(
    enc: GPUCommandEncoder,
    frame: FrameOutput,
    denoise: AccumulationFilter,
    model: SuperResolution,
    targetSize: { width: number; height: number },
  ): GPUTexture {
    const filtered = denoisePass.apply(enc, frame.color, frame.revision, denoise);
    if (model === "off") {
      sr?.dispose();
      sr = undefined;
      upscaledSource = undefined;
      upscaledKey = "";
      return filtered;
    }
    if (!sr || sr.model !== model || sr.width !== frame.width || sr.height !== frame.height) {
      sr?.dispose();
      sr = createWebSR(device, model, frame.width, frame.height);
      upscaledSource = undefined;
      upscaledKey = "";
    }
    const key = `${frame.revision}:${denoise}`;
    const result = sr.upscale(enc, filtered, upscaledSource !== frame.color || upscaledKey !== key, targetSize);
    upscaledSource = frame.color;
    upscaledKey = key;
    return result;
  }

  function blitBind(texture: GPUTexture): GPUBindGroup {
    let bind = blitBinds.get(texture);
    if (!bind) {
      bind = device.createBindGroup({
        layout: blitPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView({ dimension: "2d", baseArrayLayer: 0, arrayLayerCount: 1 }) },
          { binding: 1, resource: blitSampler },
        ],
      });
      blitBinds.set(texture, bind);
    }
    return bind;
  }

  async function readFrame(frame: FrameOutput, options: ExportPNGOptions) {
    const denoise = options.denoise ?? "off";
    const model = options.superResolution ?? "off";
    const scale = model !== "off" && options.saveSuperResolution2x ? 2 : 1;
    const size = { width: frame.width * scale, height: frame.height * scale };
    if (Math.max(size.width, size.height) > device.limits.maxTextureDimension2D) {
      throw Error("PNG 的边长超过设备上限，请降低输出尺寸或关闭「保存 2× 超分原图」。");
    }
    const enc = device.createCommandEncoder();
    const image = processFrame(enc, frame, denoise, model, size);
    device.queue.submit([enc.finish()]);
    return { rgba: await readTexture(device, image, 4), ...size };
  }

  return {
    format,
    get bytes() {
      return denoisePass.bytes + (sr?.bytes ?? 0);
    },
    present(frame: FrameOutput, options: PresentOptions = {}): boolean {
      const denoise = options.denoise ?? "off";
      const model = options.superResolution ?? "off";
      const layers = options.layers?.items.length ? options.layers : undefined;
      const targetSize =
        options.displaySize && (model !== "off" || layers)
          ? options.displaySize
          : { width: frame.width, height: frame.height };

      if (sameSnapshot(lastSnapshot, frame, denoise, model, targetSize, layers)) return false;
      const items = layers ? [...layers.items] : [];
      lastSnapshot = {
        revision: frame.revision,
        width: frame.width,
        height: frame.height,
        denoise,
        model,
        targetWidth: targetSize.width,
        targetHeight: targetSize.height,
        color: frame.color,
        depth: frame.depth,
        hasLayers: !!layers,
        camX: layers?.camera.position[0] ?? 0,
        camY: layers?.camera.position[1] ?? 0,
        camZ: layers?.camera.position[2] ?? 0,
        yaw: layers?.camera.yaw ?? 0,
        pitch: layers?.camera.pitch ?? 0,
        ortho: layers?.camera.ortho,
        fov: layers?.camera.fov,
        aspect: layers?.aspect ?? 0,
        cssWidth: layers?.cssWidth ?? 0,
        cssHeight: layers?.cssHeight ?? 0,
        items,
        layerRevisions: items.map((l) => l.revision),
      };

      if (canvas.width !== targetSize.width || canvas.height !== targetSize.height) {
        canvas.width = targetSize.width;
        canvas.height = targetSize.height;
      }

      const enc = device.createCommandEncoder();
      const image = processFrame(enc, frame, denoise, model, targetSize);
      const backbuffer = ctx.getCurrentTexture();

      if (!layers && image.width === targetSize.width && image.height === targetSize.height) {
        enc.copyTextureToTexture({ texture: image }, { texture: backbuffer }, [targetSize.width, targetSize.height]);
      } else {
        const pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view: backbuffer.createView(),
              loadOp: "clear",
              clearValue: [0, 0, 0, 1],
              storeOp: "store",
            },
          ],
        });
        pass.setPipeline(blitPipeline);
        pass.setBindGroup(0, blitBind(image));
        pass.draw(3);
        if (layers) {
          let sceneDepth = frame.depth && depthViews.get(frame.depth);
          if (!sceneDepth && frame.depth) {
            sceneDepth = frame.depth.createView();
            depthViews.set(frame.depth, sceneDepth);
          }
          const view = {
            camera: layers.camera,
            aspect: layers.aspect,
            cssWidth: layers.cssWidth,
            cssHeight: layers.cssHeight,
            outputWidth: targetSize.width,
            outputHeight: targetSize.height,
            sceneDepth: sceneDepth ?? null,
          };
          for (const layer of items) layer.draw(pass, view);
        }
        pass.end();
      }

      device.queue.submit([enc.finish()]);
      return true;
    },
    readFrame,
    async renderToPNG(frame: FrameOutput, options: ExportPNGOptions = {}): Promise<Blob> {
      const { rgba, width, height } = await readFrame(frame, options);
      return rgbaToPNG(rgba, width, height);
    },
    dispose() {
      lastSnapshot = null;
      upscaledSource = undefined;
      upscaledKey = "";
      sr?.dispose();
      sr = undefined;
      denoisePass.dispose();
      ctx.unconfigure();
    },
  };
}

export type Compositor = ReturnType<typeof createCompositor>;
