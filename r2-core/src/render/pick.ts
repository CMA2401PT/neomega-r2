/// <reference types="@webgpu/types" />
import { cameraRay } from "./camera.ts";
import { readTexture } from "./film.ts";
import type { Program, ProgramRegistry } from "./programs.ts";
import type { FrameParams } from "./uniforms.ts";
import type { ObjectStore } from "../objects/store.ts";
import type { Camera, PickResult } from "../contracts.ts";

export interface PickPixelOptions {
  width: number;
  height: number;
  x: number;
  y: number;
  objects?: boolean;
  voxel?: boolean;
}

export interface PickTarget {
  hdr: GPUTextureView;
  history: GPUBindGroup;
  width: number;
  height: number;
}

export interface PickContext {
  device: GPUDevice;
  programs: ProgramRegistry;
  pickHistory: GPUBindGroup;
  fragmentOffsets: Map<number, number[]>;
  getObjects(): ObjectStore;
  getWorldOrigin(): number[];
  getWaterTime(): number;
  getGeneration(): number;
  prepare(camera: Camera, program: Program, frame: FrameParams, history: boolean, sampleIndex?: number): number;
  trace(enc: GPUCommandEncoder, program: Program, target: PickTarget): void;
}

/** 解码 ray.glsl 写入的八面体单位法线。 */
export function decodeOctahedralNormal(x: number, y: number): [number, number, number] {
  const z = 1 - Math.abs(x) - Math.abs(y);
  const t = Math.max(0, -z);
  const nx = x + (x >= 0 ? -t : t);
  const ny = y + (y >= 0 ? -t : t);
  const length = Math.hypot(nx, ny, z) || 1;
  return [nx / length, ny / length, z / length];
}

/**
 * [Contract] 1) 屏幕 Y 轴翻转遵循左上角原点到 GLSL gl_FragCoord 底左原点的对称约定;
 * 2) 读回后校验 generation 与 objectVersion，避免跨世界/对象替换返回过期命中。
 */
export async function pickPixel(
  ctx: PickContext,
  camera: Camera,
  pixel: PickPixelOptions,
): Promise<PickResult | null> {
  const tier: Program =
    !pixel.voxel &&
    (pixel.objects || ctx.programs.has("basic") || ctx.programs.has("shading") || ctx.programs.has("accumulation"))
      ? "basic-pick"
      : "voxel-pick";
  await ctx.programs.compile(tier);
  const target = ctx.device.createTexture({
    size: [1, 1],
    format: "rgba32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  try {
    const store = ctx.getObjects();
    // 宿主可以在两帧之间移动对象并立即拾取，位姿应当与当前空间目录使用同一世界原点。
    if (pixel.objects) store.update(ctx.getWaterTime(), ctx.getWorldOrigin());
    ctx.prepare(
      camera,
      tier,
      {
        ...pixel,
        objects: pixel.objects ?? false,
        pickPixel: [Math.floor(pixel.x) + 0.5, pixel.height - Math.floor(pixel.y) - 0.5],
      },
      false,
    );
    const enc = ctx.device.createCommandEncoder();
    ctx.trace(enc, tier, { hdr: target.createView(), history: ctx.pickHistory, width: 1, height: 1 });
    ctx.device.queue.submit([enc.finish()]);
    const ray = cameraRay(camera, { ...pixel, x: Math.floor(pixel.x), y: Math.floor(pixel.y) });
    const objectVersion = store.version;
    const worldVersion = ctx.getGeneration();
    const hit = new Float32Array((await readTexture(ctx.device, target, 16)).buffer);
    if (hit[0] < 0 || ctx.getGeneration() !== worldVersion) return null;
    const [, ox, oy, owner] = hit;
    const normal = decodeOctahedralNormal(ox, oy);
    if (owner > 0) {
      if (store.version !== objectVersion) return null;
      const found = store.findBySlot(owner - 1);
      if (!found) return null;
      return { objectKey: found.key, position: found.position.map(Math.floor), normal };
    }
    const offset = ctx.fragmentOffsets.get(-owner);
    return {
      position: ray.origin.map(
        (v, i) => Math.floor(v + ray.direction[i] * hit[0] - normal[i] * 0.002) - (offset?.[i] ?? 0),
      ),
      normal,
    };
  } finally {
    target.destroy();
  }
}
