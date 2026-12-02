import { exportPanorama, panoramaLayout, panoramaSize, type ChunkBounds } from "neomega-r2-core/extra-utils/large-view";
import type { Camera, WorldSession } from "neomega-r2-core";
import type { FullscreenMap } from "./map.ts";
import { maxTerrainCacheMiB } from "../settings/config.ts";
import { element } from "../layout/dom.ts";

type ExportOptions = Parameters<typeof exportPanorama>[1];
type MapOptions = Pick<ExportOptions, "farRadius" | "nearRadius" | "nearPosition" | "tier" | "lighting" | "supersample" | "samples" | "readFrame" | "outputScale">;
interface Snapshot extends MapOptions {
  session: WorldSession;
  name: string;
  pixelsPerBlock: number;
  terrainCache: {
    rawMiB: number;
    preparedMiB: number;
    apply(rawMiB: number, preparedMiB: number): void;
  };
}

const pixels = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 0 });

function duration(seconds: number) {
  if (seconds < 1) return "不足 1 秒";
  if (seconds < 90) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600) return `${Math.round(seconds / 6) / 10} 分钟`;
  return `${Math.round(seconds / 360) / 10} 小时`;
}

function showEstimate(tiles: number, renderPixels: number, samples: number, outputPixels: number) {
  // 同一 108 块光影视角的实测基准。地形以分块数近似，无法预知用户设备和各窗口的缓存命中。
  const load = Math.max(1, 6 * tiles / 108);
  const draw = 61 * (renderPixels / 25_000_000) * (samples / 16);
  const png = 2 * outputPixels / 25_000_000;
  const total = load + draw + png;
  const loadPercent = Math.round(100 * load / total);
  const drawPercent = Math.round(100 * draw / total);
  element("panorama-time").textContent = `预计用时约 ${duration(total)}`;
  element("panorama-load-time").textContent = `${duration(load)}（${loadPercent}%） · ${tiles} 块`;
  element("panorama-draw-time").textContent = `${duration(draw)}（${drawPercent}%） · ${pixels.format(renderPixels)}像素 × ${samples} 次采样`;
  element("panorama-png-time").textContent = `${duration(png)}（${100 - loadPercent - drawPercent}%） · ${pixels.format(outputPixels)}像素`;
}

/** 模态框打开时固定取景与布光，运行中暂停交互绘制；所有退出路径都归还会话。 */
export function bindPanorama(map: FullscreenMap, snapshot: () => Snapshot | null, resume: () => void) {
  const dialog = element<HTMLDialogElement>("panorama-dialog");
  const form = element<HTMLFormElement>("panorama-form");
  const fields = element<HTMLFieldSetElement>("panorama-fields");
  const cacheFields = element<HTMLFieldSetElement>("panorama-cache");
  const save = element<HTMLButtonElement>("panorama-save");
  const status = element<HTMLOutputElement>("panorama-status");
  const range = element("panorama-range");
  const estimate = element("panorama-estimate");
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const rawCache = input("rawTerrainCacheMiB"), preparedCache = input("preparedTerrainCacheMiB");
  rawCache.max = preparedCache.max = String(maxTerrainCacheMiB);
  let state: (Snapshot & { camera: Camera; planeY: number }) | null = null;
  let job: AbortController | null = null;

  function values() {
    function chunkAt(name: string) {
      const block = input(name).valueAsNumber;
      if (!Number.isSafeInteger(block)) throw Error("请输入整数方块坐标");
      return Math.floor(block / 16);
    }
    const x1 = chunkAt("x1"), x2 = chunkAt("x2"), z1 = chunkAt("z1"), z2 = chunkAt("z2");
    const bounds: ChunkBounds = { x1: Math.min(x1, x2), x2: Math.max(x1, x2),
      z1: Math.min(z1, z2), z2: Math.max(z1, z2) };
    return { bounds, pixelsPerBlock: input("density").valueAsNumber };
  }
  function measure() {
    if (!state || job) return;
    try {
      const { bounds, pixelsPerBlock } = values();
      const { width, height } = panoramaSize(state.camera, bounds, pixelsPerBlock);
      const { total, outputWidth, outputHeight } = panoramaLayout(width, height, pixelsPerBlock, state.outputScale, state.session.renderer.maxTextureSize);
      const samples = state.tier === "accumulation" ? state.samples : state.supersample ** 2;
      showEstimate(total, width * height, samples, outputWidth * outputHeight);
      estimate.hidden = false;
      range.textContent = `实际方块范围（${bounds.x1 * 16}, ${bounds.z1 * 16}）至（${bounds.x2 * 16 + 15}, ${bounds.z2 * 16 + 15}）`;
      status.textContent = `${outputWidth} × ${outputHeight} 像素`;
      save.disabled = !rawCache.validity.valid || !preparedCache.validity.valid;
      if (save.disabled) status.textContent = `缓存预算须为 0 至 ${maxTerrainCacheMiB} 的整数（MiB）`;
    } catch (e) {
      estimate.hidden = true;
      range.textContent = "";
      status.textContent = e instanceof Error ? e.message : String(e);
      save.disabled = true;
    }
  }
  function close() {
    job?.abort();
    state = null;
    if (dialog.open) dialog.close();
  }
  element("map-panorama").onclick = () => {
    const options = snapshot();
    if (!options || !map.open || !map.orthographic || job) return;
    state = { ...options, camera: map.camera, planeY: map.center[1] };
    const corners = [0, innerWidth].flatMap(x => [0, innerHeight].map(y => map.point({ x, y })));
    for (const [key, axis] of [["x", 0], ["z", 2]] as const) {
      const coords = corners.map(p => p[axis]);
      input(key + "1").value = String(Math.floor(Math.min(...coords)));
      input(key + "2").value = String(Math.ceil(Math.max(...coords)) - 1);
    }
    input("density").value = String(options.pixelsPerBlock);
    const grid = options.supersample;
    element("panorama-sampling").textContent = `沿用「设置 → 输出 → 导出当前画面」的超采样（${grid}×${grid}）。`;
    rawCache.valueAsNumber = options.terrainCache.rawMiB;
    preparedCache.valueAsNumber = options.terrainCache.preparedMiB;
    fields.disabled = cacheFields.disabled = false;
    measure();
    dialog.showModal();
  };
  form.oninput = measure;
  element("panorama-cancel").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!state || job || !form.reportValidity()) return;
    const { terrainCache, ...options } = state;
    const controller = new AbortController();
    job = controller;
    fields.disabled = cacheFields.disabled = save.disabled = true;
    status.textContent = "准备渲染…";
    try {
      terrainCache.apply(rawCache.valueAsNumber, preparedCache.valueAsNumber);
      const png = await exportPanorama(options.session, {
        ...options, ...values(), signal: controller.signal,
        progress(done, total) {
          status.textContent = done === total ? "正在生成 PNG…" : `正在绘制 ${done + 1} / ${total} 块`;
        },
      });
      controller.signal.throwIfAborted();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(png);
      link.download = `${options.name}-全景.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      dialog.close();
    } catch (e) {
      if (!controller.signal.aborted) status.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      job = null;
      fields.disabled = cacheFields.disabled = save.disabled = false;
      resume();
    }
  };
  return { get running() { return !!job; }, close };
}
