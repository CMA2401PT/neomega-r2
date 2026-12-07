import type { WorkerRequest, WorkerResponse } from "../scene/worker.ts";

declare const R2_SCENE_WORKER: string;

export interface SceneWorkerLike {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface WorkerFactoryOptions {
  workerURL?: string | URL;
  workerType?: WorkerType;
  createWorker?: () => SceneWorkerLike;
}

/** 创建场景准备 Worker：独立发布包内嵌源码支持跨域页面，测试可通过 createWorker 注入替身。 */
export function createSceneWorker(options: WorkerFactoryOptions): SceneWorkerLike {
  if (options.createWorker) return options.createWorker();
  const workerURL = typeof R2_SCENE_WORKER === "undefined"
    ? options.workerURL ?? new URL("../scene/worker.js", import.meta.url)
    : options.workerURL || undefined;
  if (workerURL !== undefined) {
    return new Worker(workerURL, { type: options.workerType ?? "module" });
  }
  const url = URL.createObjectURL(new Blob([R2_SCENE_WORKER], { type: "text/javascript" }));
  try {
    return new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}
