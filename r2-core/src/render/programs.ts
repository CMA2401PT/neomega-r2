/// <reference types="@webgpu/types" />
import type { Tier } from "./options.ts";

declare const R2_SHADERS: Record<string, string> | undefined;

export type Program = Tier | "photo" | "basic-pick" | "voxel-pick";

export type RayProgram = { slots: string[] } & (
  | { kind: "render"; pipeline: GPURenderPipeline }
  | {
      kind: "compute";
      pipeline: GPUComputePipeline;
      retry: GPUComputePipeline;
      groupWidth: number;
      groupHeight: number;
    }
);

export interface PipelineLayouts {
  sceneLayout: GPUBindGroupLayout;
  historyLayout: GPUBindGroupLayout;
  outputLayout: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  computeLayout: GPUPipelineLayout;
}

export function createPipelineLayouts(device: GPUDevice): PipelineLayouts {
  const rayStages = GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE;
  const layout: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: rayStages, buffer: { type: "uniform" } },
    { binding: 3, visibility: rayStages, buffer: { type: "read-only-storage" } },
    { binding: 14, visibility: rayStages, sampler: { type: "filtering" } },
  ];
  for (const binding of [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17]) {
    const integer = [1, 2, 4, 6].includes(binding),
      unfiltered = [5, 7, 15, 16].includes(binding);
    layout.push({
      binding,
      visibility: rayStages,
      texture: {
        viewDimension: binding <= 2 ? "3d" : [10, 11, 13].includes(binding) ? "2d-array" : "2d",
        sampleType: integer ? "uint" : unfiltered ? "unfilterable-float" : "float",
      },
    });
  }
  const sceneLayout = device.createBindGroupLayout({ entries: layout });
  const historyLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: rayStages, texture: { sampleType: "unfilterable-float" } },
      { binding: 1, visibility: rayStages, storageTexture: { format: "r32float", access: "write-only" } },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [sceneLayout, historyLayout] });
  const outputLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { format: "rgba32float", access: "write-only" },
      },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    ],
  });
  const computeLayout = device.createPipelineLayout({
    bindGroupLayouts: [sceneLayout, historyLayout, outputLayout],
  });
  return { sceneLayout, historyLayout, outputLayout, pipelineLayout, computeLayout };
}

export function programKey(tier: Tier, purpose?: "photo"): Program {
  return purpose === "photo" && tier === "accumulation" ? "photo" : tier;
}

async function loadShaderSource(name: string): Promise<string> {
  if (typeof R2_SHADERS !== "undefined" && Object.hasOwn(R2_SHADERS, name)) return R2_SHADERS[name];
  const response = await fetch(new URL(name, import.meta.url));
  if (!response.ok) throw Error("无法加载 " + name);
  return response.text();
}

export class ProgramRegistry {
  private readonly device: GPUDevice;
  private readonly vert: GPUShaderModule;
  private readonly layouts: PipelineLayouts;
  private readonly programs = new Map<Program, RayProgram>();
  private readonly jobs = new Map<Program, Promise<void>>();

  constructor(device: GPUDevice, vert: GPUShaderModule, layouts: PipelineLayouts) {
    this.device = device;
    this.vert = vert;
    this.layouts = layouts;
  }

  has(program: Program): boolean {
    return this.programs.has(program);
  }

  isCompiling(program: Program): boolean {
    return this.jobs.has(program);
  }

  get(program: Program): RayProgram {
    const ray = this.programs.get(program);
    if (!ray) throw Error(`渲染档位尚未编译：${program}，请先调用 renderer.compile()`);
    return ray;
  }

  compile(program: Program): Promise<void> {
    if (this.programs.has(program)) return Promise.resolve();
    let job = this.jobs.get(program);
    if (!job) {
      job = this.build(program).finally(() => this.jobs.delete(program));
      this.jobs.set(program, job);
    }
    return job;
  }

  private async build(program: Program): Promise<void> {
    const name = program + ".wgsl";
    const code = await loadShaderSource(name);
    const slots = code.match(/^\/\/ Uniform slots: (.*)$/m)?.[1].trim().split(",");
    if (!slots) throw Error("无效的 R2 着色器 " + name);
    const module = this.device.createShaderModule({ code });
    if (program === "shading" || program === "accumulation" || program === "photo") {
      const size = /@workgroup_size\((\d+),\s*(\d+),\s*1\)/.exec(code);
      if (!size) throw Error("着色器缺少工作组尺寸 " + program);
      const makePipeline = (shader: GPUShaderModule, label: string) =>
        this.device.createComputePipelineAsync({
          label,
          layout: this.layouts.computeLayout,
          compute: { module: shader, entryPoint: "main" },
        });
      const [pipeline, retry] = await Promise.all([
        makePipeline(module, program),
        loadShaderSource(program + "-retry.wgsl").then((retryCode) =>
          makePipeline(this.device.createShaderModule({ code: retryCode }), program + "-retry"),
        ),
      ]);
      this.programs.set(program, {
        kind: "compute",
        pipeline,
        retry,
        slots,
        groupWidth: Number(size[1]),
        groupHeight: Number(size[2]),
      });
      return;
    }
    const pipeline = await this.device.createRenderPipelineAsync({
      label: program,
      layout: this.layouts.pipelineLayout,
      vertex: { module: this.vert, entryPoint: "vert" },
      fragment: {
        module,
        entryPoint: "main",
        targets: [{ format: "rgba32float" }],
      },
    });
    this.programs.set(program, { kind: "render", pipeline, slots });
  }
}
