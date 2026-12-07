/// <reference types="@webgpu/types" />
import {
  type CaptureOptions,
  type RenderOptions,
  type RendererOptions,
  type Tier,
} from "./options.ts";
import type { Camera, FrameOutput } from "../contracts.ts";
import { hasVisibleAnimation } from "./animation.ts";
import { loadTextureSet, type TextureSet } from "./textures.ts";
import { GPUWorld, materialTextures, objectTextures } from "./resources.ts";
import { MAX_REGION_POOL_WORDS } from "./region-directory.ts";
import { displayPipelines, frameFilm, group, readTexture, vertex } from "./film.ts";
import { createPipelineLayouts, programKey, ProgramRegistry, type Program } from "./programs.ts";
import { packFrameUniforms, type FrameParams } from "./uniforms.ts";
import { pickPixel, type PickPixelOptions } from "./pick.ts";
import {
  createCaptureSession,
  type CaptureSession,
  type TracePartArgs,
  type TracePartResult,
  type TraceTarget,
} from "./capture.ts";

export type { CaptureSession };

type Film = ReturnType<typeof frameFilm>;
// 780M 在文明裂痕的 700×500 整帧可持续累积，更大的画幅沿用拍照的图块尺寸。
const FULL_SAMPLE_PIXELS = 700 * 500;
const TILE_SIZE = 256;
const ZERO_ORIGIN = [0, 0, 0];

/** 创建纯离屏 WebGPU 射线渲染核心；每帧产出颜色纹理与可选深度纹理。 */
export async function createRenderer({
  tier: initial = "shading",
  depthOutput = false,
  assets = "/r2/assets/",
  readResource,
  onProgress,
}: RendererOptions = {}) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter)
    throw Error(
      navigator.gpu
        ? "无法取得 WebGPU 设备。请重启浏览器或桌面查看器后重试，并检查硬件加速是否开启。"
        : "当前页面无法使用 WebGPU。请使用支持 WebGPU 的浏览器，并通过 HTTPS、localhost 或本地导出文件打开。",
    );
  const poolLimit = Math.min(
    MAX_REGION_POOL_WORDS * Uint32Array.BYTES_PER_ELEMENT,
    adapter.limits.maxStorageBufferBindingSize,
    adapter.limits.maxBufferSize,
  );
  const device = await adapter.requestDevice({
    requiredLimits: { maxStorageBufferBindingSize: poolLimit, maxBufferSize: poolLimit },
    requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
  });

  try {
    let fatal = "",
      disposed = false;
    let notifyFailure!: (message: string) => void;
    const failure = new Promise<string>((resolve) => {
      notifyFailure = resolve;
    });
    function fail(message: string) {
      if (disposed || fatal) return;
      fatal = message;
      notifyFailure(message);
    }
    device.lost.then((info) => fail("WebGPU 设备连接中断。" + (info.message || info.reason)));
    device.addEventListener("uncapturederror", (e) => fail("WebGPU 绘制出错。" + e.error.message));

    const layouts = createPipelineLayouts(device);
    const vert = device.createShaderModule({ code: vertex });
    const programs = new ProgramRegistry(device, vert, layouts);
    let outputs = new WeakMap<GPUTextureView, GPUBindGroup>();
    let retryMask: GPUBuffer | undefined;

    await onProgress?.({ index: 1, total: 3, label: "正在编译 WebGPU " + initial + " 着色器…" });
    const compile = (tier: Tier, purpose?: "photo") => programs.compile(programKey(tier, purpose));
    await compile(initial);

    await onProgress?.({ index: 2, total: 3, label: "正在加载材质与方块模型…" });
    const readMaterial =
      readResource ??
      (() => {
        const base = typeof document !== "undefined" ? document.baseURI : globalThis.location?.href;
        const baseURL = base ? new URL(assets, base) : new URL(assets);
        return async (name: string) => {
          const response = await fetch(new URL(name, baseURL));
          if (!response.ok) throw Error("无法加载材质 " + name + "：" + response.status);
          return response;
        };
      })();

    const set = await loadTextureSet(readMaterial),
      { catalog, states } = set;
    const references = set.files.get("quad-references.bin");
    if (!references) throw Error("材质包缺少必要文件：quad-references.bin");
    let materials = materialTextures(device, set, references),
      objects = objectTextures(device),
      generation = 0,
      world: GPUWorld | null = null;

    await onProgress?.({ index: 3, total: 3, label: "正在准备 WebGPU 绘制缓冲区…" });
    const fx = await displayPipelines(device, vert),
      sampler = device.createSampler({ minFilter: "nearest", magFilter: "nearest", mipmapFilter: "linear" });
    const frameBuffer = device.createBuffer({
      size: 1024,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const uniformScratch = new Float32Array(256);
    const emptyInfo = device.createTexture({
      size: [1, 1, 1],
      dimension: "3d",
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const emptyTree = device.createTexture({
      size: [1, 1, 1],
      dimension: "3d",
      format: "r32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const emptyPool = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE });
    const emptyHistory = device.createTexture({
      size: [1, 1],
      format: "rgba32float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    // 只输出颜色、拾取或抓取时共用这个占位绑定，着色器跳过深度写入。
    const unusedDepth = device
      .createTexture({ size: [1, 1], format: "r32float", usage: GPUTextureUsage.STORAGE_BINDING })
      .createView();
    const pickHistory = group(device, layouts.historyLayout, [
      [0, emptyHistory.createView()],
      [1, unusedDepth],
    ]);

    let boundPool: GPUBuffer;
    function bind() {
      boundPool = world?.pool ?? emptyPool;
      const pairs: [number, GPUBindingResource][] = [
        [0, { buffer: frameBuffer }],
        [1, (world?.info ?? emptyInfo).createView()],
        [2, (world?.tree ?? emptyTree).createView()],
        [3, { buffer: world?.pool ?? emptyPool }],
        [14, sampler],
        [16, objects.table.createView()],
        [17, objects.atlas.createView()],
      ];
      materials.views.forEach((v, i) => pairs.push([i === 10 ? 15 : i + 4, v]));
      return group(device, layouts.sceneLayout, pairs);
    }

    let scene = bind(),
      waterTime = 0,
      film: Film | undefined,
      samples = 0,
      pendingFrame = false,
      epoch = 0,
      frameRevision = 0,
      sampleGeneration = 0;
    let tileProgress: { done: number; total: number } | null = null;
    let currentFrame: FrameOutput | null = null;
    let frameDone: Promise<void> = Promise.resolve();
    let waitingSince: number | null = null;
    let latestWork: Promise<void> | undefined;

    function cancelAccumulation() {
      sampleGeneration++;
      samples = 0;
      tileProgress = null;
    }

    function waitForDraw(): Promise<void> {
      const work = device.queue.onSubmittedWorkDone();
      latestWork = work;
      waitingSince = performance.now();
      return work.finally(() => {
        if (latestWork === work) waitingSince = null;
      });
    }

    const times: number[] = [];
    const queries = device.features.has("timestamp-query")
      ? device.createQuerySet({ type: "timestamp", count: 2 })
      : null;
    function resetTiming() {
      epoch++;
      times.length = 0;
    }

    function prepare(camera: Camera, program: Program, o: FrameParams, history: boolean, sampleIndex = 0): number {
      if (boundPool !== (world?.pool ?? emptyPool)) scene = bind();
      if (fatal) throw Error(fatal);
      const ray = programs.get(program);
      const exposure = packFrameUniforms(
        uniformScratch,
        ray.slots,
        camera,
        o,
        {
          worldOrigin: world?.origin ?? ZERO_ORIGIN,
          worldSize: world?.size ?? ZERO_ORIGIN,
          hasWorld: !!world,
          catalog,
          objectsEnabled: objects.store.enabled !== false,
        },
        history,
        sampleIndex,
      );
      device.queue.writeBuffer(frameBuffer, 0, uniformScratch);
      return exposure;
    }

    /**
     * [Contract] 1) 计算档位执行两遍（cube pass 写 retryMask，retry pass 补画非立方体），须与 dispatch.comp 工作组尺寸一致;
     * 2) retryMask 扩容时重建 WeakMap<GPUTextureView, GPUBindGroup> 绑定。
     */
    function trace(enc: GPUCommandEncoder, program: Program, target: TraceTarget, tile?: number[], timer = false) {
      const ray = programs.get(program);
      const timestampWrites =
        timer && queries ? { querySet: queries, beginningOfPassWriteIndex: 0 } : undefined;
      if (ray.kind === "compute") {
        const groupsX = Math.ceil((tile?.[2] ?? target.width) / ray.groupWidth);
        const groupsY = Math.ceil((tile?.[3] ?? target.height) / ray.groupHeight);
        const bytes = groupsX * groupsY * 4;
        if (!retryMask || retryMask.size < bytes) {
          retryMask?.destroy();
          retryMask = device.createBuffer({
            size: bytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          outputs = new WeakMap();
        }
        enc.clearBuffer(retryMask, 0, bytes);
        let output = outputs.get(target.hdr);
        if (!output) {
          output = group(device, layouts.outputLayout, [
            [0, target.hdr],
            [1, { buffer: retryMask }],
          ]);
          outputs.set(target.hdr, output);
        }
        for (const pipeline of [ray.pipeline, ray.retry]) {
          const pass = enc.beginComputePass({
            timestampWrites: pipeline === ray.pipeline ? timestampWrites : undefined,
          });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, scene);
          pass.setBindGroup(1, target.history);
          pass.setBindGroup(2, output);
          pass.dispatchWorkgroups(groupsX, groupsY);
          pass.end();
        }
        return;
      }
      const pass = enc.beginRenderPass({
        colorAttachments: [
          {
            view: target.hdr,
            loadOp: tile && tile[0] + tile[1] > 0 ? "load" : "clear",
            clearValue: [0, 0, 0, 0],
            storeOp: "store",
          },
        ],
        timestampWrites,
      });
      pass.setPipeline(ray.pipeline);
      pass.setBindGroup(0, scene);
      pass.setBindGroup(1, target.history);
      if (tile) pass.setScissorRect(tile[0], tile[1], tile[2], tile[3]);
      pass.draw(3);
      pass.end();
    }

    function tracePart({
      camera,
      program,
      frame,
      history,
      sample,
      target,
      tile,
      timer = false,
    }: TracePartArgs): TracePartResult {
      let bounds: number[] | undefined;
      let total = 1;
      let effective = frame;
      if (tile !== null) {
        const columns = Math.ceil(target.width / TILE_SIZE);
        total = columns * Math.ceil(target.height / TILE_SIZE);
        const x = (tile % columns) * TILE_SIZE,
          y = Math.floor(tile / columns) * TILE_SIZE;
        bounds = [x, y, Math.min(TILE_SIZE, target.width - x), Math.min(TILE_SIZE, target.height - y)];
        effective = { ...frame, tileOrigin: [x, y] };
      }
      const exposure = prepare(camera, program, effective, history, sample);
      const enc = device.createCommandEncoder();
      trace(enc, program, target, bounds, timer);
      return { enc, exposure, total, last: (tile ?? 0) + 1 === total };
    }

    function submitTimedFrame(enc: GPUCommandEncoder, stamp: number) {
      let read: GPUBuffer | undefined,
        resolve: GPUBuffer | undefined;
      if (queries) {
        resolve = device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        });
        read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        enc.resolveQuerySet(queries, 0, 2, resolve, 0);
        enc.copyBufferToBuffer(resolve, 0, read, 0, 16);
      }
      device.queue.submit([enc.finish()]);
      if (read) {
        const buffer = read;
        void buffer
          .mapAsync(GPUMapMode.READ)
          .then(() => {
            const [a, b] = new BigUint64Array(buffer.getMappedRange());
            if (stamp === epoch && b > a) {
              times.push(Number(b - a) / 1e6);
              if (times.length > 240) times.shift();
            }
          })
          // 设备丢失或提前 dispose 时计时读回可安全忽略，不影响主绘制路径。
          .catch(() => {})
          .finally(() => {
            buffer.destroy();
            resolve?.destroy();
          });
      }
    }

    /**
     * [Contract] 1) 未编译 tier 立即抛错（不与 pendingFrame 背压混淆）;
     * 2) 同时仅允许 1 帧交互在途，GPU 忙时返回 false; 3) sampleGeneration 守卫累积取消竞态。
     */
    function submitFrame(camera: Camera, o: RenderOptions): boolean {
      const tier: Program = o.accumulate ? "accumulation" : (o.tier ?? "shading");
      if (fatal) throw Error(fatal);
      if (!programs.has(tier)) throw Error(`渲染档位尚未编译：${tier}，请先调用 renderer.compile()`);
      if (!o.accumulate || film?.width !== o.width || film?.height !== o.height) cancelAccumulation();
      if (pendingFrame) return false;
      const writeDepth = !o.accumulate && (o.depthOutput ?? depthOutput);
      if (!film || film.width !== o.width || film.height !== o.height) {
        film?.dispose();
        currentFrame = null;
        film = frameFilm(device, fx, layouts.historyLayout, o.width, o.height, unusedDepth);
        resetTiming();
      }
      if (writeDepth) film.enableDepth();
      if (!o.accumulate) waterTime = o.time ?? 0;
      objects.store.update(o.time ?? 0, world?.origin ?? ZERO_ORIGIN);
      const stamp = sampleGeneration;
      const tiled = !!o.accumulate && film.width * film.height > FULL_SAMPLE_PIXELS;
      const currentFilm = film,
        target = film.next(),
        sample = samples;
      const timingEpoch = epoch,
        opts: FrameParams = { ...o, time: waterTime, writeDepth };
      const view = { ...camera, position: camera.position.slice() };
      async function renderLoop(): Promise<void> {
        for (let tile = 0; ; tile++) {
          const { enc, exposure, total, last } = tracePart({
            camera: view,
            program: tier,
            frame: opts,
            history: sample > 0,
            sample,
            target,
            tile: tiled ? tile : null,
            timer: tile === 0,
          });
          if (tiled) tileProgress = { done: tile, total };
          if (last) {
            currentFilm.composite(enc, exposure, !!o.debug, queries);
            submitTimedFrame(enc, timingEpoch);
            const depth = o.accumulate ? (currentFrame?.depth ?? null) : writeDepth ? currentFilm.depth : null;
            currentFrame = {
              color: currentFilm.color,
              depth,
              width: currentFilm.width,
              height: currentFilm.height,
              revision: ++frameRevision,
            };
          } else device.queue.submit([enc.finish()]);
          await waitForDraw();
          if (disposed || fatal || stamp !== sampleGeneration) return;
          if (last) {
            if (o.accumulate) samples++;
            tileProgress = null;
            return;
          }
        }
      }
      pendingFrame = true;
      frameDone = renderLoop().finally(() => {
        pendingFrame = false;
      });
      frameDone.catch((error) => fail("WebGPU 绘制中断。" + String(error)));
      return true;
    }

    function render(camera: Camera, o: RenderOptions & { synchronize: true }): Promise<boolean>;
    function render(camera: Camera, o: RenderOptions & { synchronize?: false }): boolean;
    function render(camera: Camera, o: RenderOptions): boolean | Promise<boolean>;
    function render(camera: Camera, o: RenderOptions) {
      if (o.synchronize) {
        if (!o.accumulate) cancelAccumulation();
        return frameDone.then(async () => {
          const rendered = submitFrame(camera, o);
          const stamp = sampleGeneration;
          await frameDone;
          if (fatal) throw Error(fatal);
          return rendered && stamp === sampleGeneration;
        });
      }
      return submitFrame(camera, o);
    }

    // 模型片段在烘焙时获得独立编号，片段偏移用于把跨格命中还原到所属方块。
    const fragmentOffsets = new Map<number, number[]>();
    function indexFragments() {
      fragmentOffsets.clear();
      for (const model of catalog.models)
        for (const part of model.fragments ?? []) fragmentOffsets.set(part.model, part.offset);
    }
    indexFragments();

    const pick = (camera: Camera, pixel: PickPixelOptions) =>
      pickPixel(
        {
          device,
          programs,
          pickHistory,
          fragmentOffsets,
          getObjects: () => objects.store,
          getWorldOrigin: () => world?.origin ?? ZERO_ORIGIN,
          getWaterTime: () => waterTime,
          getGeneration: () => generation,
          prepare,
          trace,
        },
        camera,
        pixel,
      );

    const createCapture = (camera: Camera, o: CaptureOptions) =>
      createCaptureSession(
        {
          device,
          fx,
          historyLayout: layouts.historyLayout,
          unusedDepth,
          programs,
          getObjects: () => objects.store,
          getWorldOrigin: () => world?.origin ?? ZERO_ORIGIN,
          tracePart,
          waitForDraw,
          fail,
        },
        camera,
        o,
      );

    function clear() {
      currentFrame = null;
      world?.dispose();
      world = null;
      objects.store.clear();
      scene = bind();
      generation++;
      cancelAccumulation();
      resetTiming();
    }

    const readyError = await device.queue.onSubmittedWorkDone().then(() => fatal);
    if (readyError) throw Error(readyError);

    return {
      device,
      failure,
      cancelAccumulation,
      get frame() {
        return currentFrame;
      },
      get tileProgress() {
        return tileProgress;
      },
      get waitingSince() {
        return waitingSince;
      },
      maxTextureSize: device.limits.maxTextureDimension2D,
      catalog,
      states,
      compile,
      render,
      pick,
      createCapture,
      ready: (tier: Tier, purpose?: "photo") => programs.has(programKey(tier, purpose)),
      compiling: (tier: Tier, purpose?: "photo") => programs.isCompiling(programKey(tier, purpose)),
      get objects() {
        return objects.store;
      },
      get version() {
        return generation + "/" + (world?.version ?? 0) + "/" + objects.store.version;
      },
      /** 最近一次成功提交的交互画面在 GPU 上完成时兑现。 */
      get frameDone() {
        return frameDone;
      },
      get accumulated() {
        return samples;
      },
      get times() {
        return times.slice();
      },
      resetTiming,
      get textureBytes() {
        return materials.bytes + objects.store.textureBytes + (world?.textureBytes ?? 0) + (film?.bytes ?? 0);
      },
      animating: (camera: Camera, size: { width: number; height: number }) =>
        hasVisibleAnimation(objects.store, camera, size),
      /** 重建并替换当前 GPUWorld 与 ObjectStore（会销毁旧世界与旧对象）。 */
      createWorld({ capacityWords = Math.floor(poolLimit / 4) } = {}) {
        if (capacityWords * 4 > poolLimit) throw Error("区域池超过当前 GPU 容量");
        const next = new GPUWorld(device, capacityWords);
        world?.dispose();
        world = next;
        objects.store.dispose();
        objects = objectTextures(device);
        scene = bind();
        generation++;
        cancelAccumulation();
        resetTiming();
        return world;
      },
      setTextures(set: TextureSet) {
        cancelAccumulation();
        const next = materialTextures(device, set, references);
        materials.dispose();
        materials = next;
        Object.assign(catalog, set.catalog);
        indexFragments();
        scene = bind();
        generation++;
        resetTiming();
      },
      /** 读回最近渲染帧的 RGBA 像素，从左上角开始逐行排列。 */
      async pixels() {
        if (!currentFrame) return new Uint8Array(0);
        return readTexture(device, currentFrame.color, 4);
      },
      /** 读回最近渲染帧的每像素深度（格），从左上角开始逐行排列。 */
      async depthPixels(): Promise<Float32Array> {
        if (!currentFrame?.depth) return new Float32Array(0);
        const bytes = await readTexture(device, currentFrame.depth, 4);
        return new Float32Array(bytes.buffer);
      },
      clear,
      dispose() {
        disposed = true;
        currentFrame = null;
        world?.dispose();
        objects.store.dispose();
        materials.dispose();
        film?.dispose();
        retryMask?.destroy();
        device.destroy();
      },
    };
  } catch (e) {
    device.destroy();
    throw e;
  }
}

export type Renderer = Awaited<ReturnType<typeof createRenderer>>;
export type {
  CaptureOptions,
  LightingOptions,
  PreviewTier,
  RenderOptions,
  RendererOptions,
  Tier,
} from "./options.ts";
