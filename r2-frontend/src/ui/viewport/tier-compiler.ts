import type { Renderer, Tier } from "neomega-r2-core";
import { TIER_NAMES } from "./render-info.ts";

export interface TierCompilerOptions {
  renderer: Renderer;
  report(event: string, data?: Record<string, unknown>): void;
  onError(message: string): void;
  onAccumulationFailed(): void;
  onStateChange(now: number): void;
}

/** 管理非初始渲染档位的后台异步编译、去重与计时状态。 */
export function createTierCompiler({
  renderer,
  report,
  onError,
  onAccumulationFailed,
  onStateChange,
}: TierCompilerOptions) {
  const jobs = new Map<Tier | "photo", { promise: Promise<void>; since: number }>();

  function compile(tier: Tier, purpose?: "photo"): Promise<void> {
    const key = purpose ?? tier;
    if (renderer.ready(tier, purpose)) return Promise.resolve();
    const existing = jobs.get(key);
    if (existing) return existing.promise;
    const since = performance.now();
    const seconds = () => +((performance.now() - since) / 1000).toFixed(1);
    report("compile-start", { tier });
    const promise = renderer
      .compile(tier, purpose)
      .then(() => report("compile-ready", { tier, seconds: seconds() }))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.stack || error.message : String(error);
        report("compile-failed", { tier, seconds: seconds(), message });
        if (tier === "accumulation") onAccumulationFailed();
        onError(`${TIER_NAMES[tier]}准备失败：${error instanceof Error ? error.message : error}`);
        throw error;
      })
      .finally(() => {
        jobs.delete(key);
        onStateChange(performance.now());
      });
    // 调用方可能不 await；错误已由 onError 与 report 处理。
    promise.catch(() => {});
    jobs.set(key, { promise, since });
    onStateChange(since);
    return promise;
  }

  return {
    compile,
    get(key: Tier | "photo") {
      return jobs.get(key);
    },
    has(key: Tier | "photo") {
      return jobs.has(key);
    },
  };
}
