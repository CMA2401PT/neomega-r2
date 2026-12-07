/// <reference types="@webgpu/types" />
import { sampleCell, type CaptureOptions } from "./options.ts";
import { frameFilm, type displayPipelines } from "./film.ts";
import { programKey, type Program, type ProgramRegistry } from "./programs.ts";
import type { FrameParams } from "./uniforms.ts";
import type { ObjectStore } from "../objects/store.ts";
import type { Camera, FrameOutput } from "../contracts.ts";

export interface CaptureSession {
  readonly samples: number;
  readonly complete: boolean;
  readonly frame: FrameOutput | null;
  step(): void;
  dispose(): void;
}

export interface TraceTarget {
  hdr: GPUTextureView;
  history: GPUBindGroup;
  width: number;
  height: number;
}

export interface TracePartArgs {
  camera: Camera;
  program: Program;
  frame: FrameParams;
  history: boolean;
  sample: number;
  target: TraceTarget;
  tile: number | null;
  timer?: boolean;
}

export interface TracePartResult {
  enc: GPUCommandEncoder;
  exposure: number;
  total: number;
  last: boolean;
}

export interface CaptureContext {
  device: GPUDevice;
  fx: Awaited<ReturnType<typeof displayPipelines>>;
  historyLayout: GPUBindGroupLayout;
  unusedDepth: GPUTextureView;
  programs: ProgramRegistry;
  getObjects(): ObjectStore;
  getWorldOrigin(): number[];
  tracePart(args: TracePartArgs): TracePartResult;
  waitForDraw(): Promise<void>;
  fail(message: string): void;
}

export function createCaptureSession(
  ctx: CaptureContext,
  camera: Camera,
  o: CaptureOptions,
): CaptureSession {
  const { width, height, tier = "accumulation" } = o;
  const program = programKey(tier, (o.bounces ?? 4) === 1 ? undefined : "photo");
  let compileError: unknown;
  if (!ctx.programs.has(program)) {
    void ctx.programs.compile(program).catch((error) => {
      compileError = error;
    });
  }
  const f = frameFilm(ctx.device, ctx.fx, ctx.historyLayout, width, height, ctx.unusedDepth),
    view = { ...camera, position: camera.position.slice() },
    grid = Math.max(1, Math.round(o.supersample ?? 1)),
    total = tier === "accumulation" ? Infinity : grid * grid;
  let done = 0,
    tile = 0,
    pending = false,
    closed = false,
    revision = 0,
    captureFrame: FrameOutput | null = null,
    target: TraceTarget;

  return {
    get samples() {
      return done;
    },
    get complete() {
      return done >= total;
    },
    get frame() {
      return captureFrame;
    },
    step() {
      if (compileError) throw compileError;
      if (closed || pending || done >= total || !ctx.programs.has(program)) return;
      if (!tile) {
        target = f.next();
        ctx.getObjects().update(o.time ?? 0, ctx.getWorldOrigin());
      }
      const jitter = sampleCell(done, grid);
      const { enc, last, exposure } = ctx.tracePart({
        camera: view,
        program,
        frame: { ...o, tier: undefined, bounces: o.bounces ?? 4, jitter },
        history: done > 0,
        sample: done,
        target,
        tile: tile++,
      });
      if (last) f.composite(enc, exposure, false);
      ctx.device.queue.submit([enc.finish()]);
      pending = true;
      ctx.waitForDraw().then(
        () => {
          pending = false;
          if (last) {
            done++;
            tile = 0;
            if (!closed) {
              captureFrame = {
                color: f.color,
                depth: null,
                width: f.width,
                height: f.height,
                revision: ++revision,
              };
            }
          }
        },
        (error) => {
          closed = true;
          ctx.fail("WebGPU 离屏采样中断。" + String(error));
        },
      );
    },
    dispose() {
      closed = true;
      captureFrame = null;
      f.dispose();
    },
  };
}
