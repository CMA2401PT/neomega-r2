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
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  let state: (Snapshot & { camera: Camera; planeY: number }) | null = null;
  let job: AbortController | null = null;

  function values() {
    const bounds: ChunkBounds = { x1: input("x1").valueAsNumber, z1: input("z1").valueAsNumber,
      x2: input("x2").valueAsNumber, z2: input("z2").valueAsNumber };
    return { bounds, pixelsPerBlock: input("density").valueAsNumber };
  }
  function measure() {
    if (!state || job) return;
    try {
      const { bounds, pixelsPerBlock } = values();
      const { width, height } = panoramaSize(state.camera, bounds, pixelsPerBlock);
      status.textContent = `${width * state.outputScale} × ${height * state.outputScale} 像素`;
      save.disabled = false;
    } catch (e) {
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
    if (!options || !map.open || job) return;
    state = { ...options, camera: map.camera, planeY: map.center[1] };
    const corners = [0, innerWidth].flatMap(x => [0, innerHeight].map(y => map.point({ x, y })));
    for (const [key, axis] of [["x", 0], ["z", 2]] as const) {
      const coords = corners.map(p => p[axis] / 16);
      input(key + "1").value = String(Math.floor(Math.min(...coords)));
      input(key + "2").value = String(Math.ceil(Math.max(...coords)) - 1);
    }
    input("density").value = String(options.pixelsPerBlock);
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
