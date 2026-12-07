import type { MinecraftAssets } from "../contracts.ts";

/**
 * [Contract] 1) 按 MinecraftAssets 惰性缓存异步解码结果;
 * 2) 加载/fetch 失败时立即从 WeakMap 驱逐已拒绝 Promise，防止单次瞬时失败永久毒化后续渲染;
 * 3) fetchChecked 强制校验 response.ok。
 */
export function createAssetCache<T>(loader: (assets: MinecraftAssets) => Promise<T>): (assets: MinecraftAssets) => Promise<T> {
  const cache = new WeakMap<MinecraftAssets, Promise<T>>();
  return (assets: MinecraftAssets) => {
    let pending = cache.get(assets);
    if (!pending) {
      pending = loader(assets).catch((error) => {
        if (cache.get(assets) === pending) cache.delete(assets);
        throw error;
      });
      cache.set(assets, pending);
    }
    return pending;
  };
}

export async function fetchAsset(url: string, label: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw Error(`无法加载${label}（${response.status}）：${url}`);
  return response;
}
