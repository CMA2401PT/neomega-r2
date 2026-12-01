import { exportPanorama, panoramaSize, type ChunkBounds } from "neomega-r2-core/extra-utils/large-view";
import type { Camera, WorldSession } from "neomega-r2-core";
import type { FullscreenMap } from "./map.ts";
import { element } from "../layout/dom.ts";

type ExportOptions = Parameters<typeof exportPanorama>[1];
type MapOptions = Pick<ExportOptions, "farRadius" | "nearRadius" | "nearPosition" | "tier" | "lighting" | "supersample" | "samples" | "readFrame" | "outputScale">;
interface Snapshot extends MapOptions {
  session: WorldSession;
  name: string;
  pixelsPerBlock: number;
}

/** 模态框打开时固定取景与布光，运行中暂停交互绘制；所有退出路径都归还会话。 */
export function bindPanorama(map: FullscreenMap, snapshot: () => Snapshot | null, resume: () => void) {
  const dialog = element<HTMLDialogElement>("panorama-dialog");
  const form = element<HTMLFormElement>("panorama-form");
  const fields = element<HTMLFieldSetElement>("panorama-fields");
  const save = element<HTMLButtonElement>("panorama-save");
  const status = element<HTMLOutputElement>("panorama-status");
  const range = element("panorama-range");
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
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
      range.textContent = `实际方块范围（${bounds.x1 * 16}, ${bounds.z1 * 16}）至（${bounds.x2 * 16 + 15}, ${bounds.z2 * 16 + 15}）`;
      status.textContent = `${width * state.outputScale} × ${height * state.outputScale} 像素`;
      save.disabled = false;
    } catch (e) {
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
    const samples = options.tier === "accumulation" ? options.samples : grid * grid;
    element("panorama-sampling").textContent = `沿用「设置 → 输出 → 导出当前画面」的超采样（${grid}×${grid}）。本次每个像素采样 ${samples} 次。`;
    fields.disabled = false;
    measure();
    dialog.showModal();
  };
  form.oninput = measure;
  element("panorama-cancel").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!state || job) return;
    const options = state, controller = new AbortController();
    job = controller;
    fields.disabled = save.disabled = true;
    status.textContent = "准备渲染…";
    try {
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
      fields.disabled = save.disabled = false;
      resume();
    }
  };
  return { get running() { return !!job; }, close };
}
