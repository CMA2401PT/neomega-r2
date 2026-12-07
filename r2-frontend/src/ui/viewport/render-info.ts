import type { SessionStats, Tier } from "neomega-r2-core";
import { element } from "../layout/dom.ts";
import type { ViewSettings } from "../settings/settings.ts";

export interface RenderInfoSnapshot {
  tierName: string;
  settings: ViewSettings;
  windowSize: readonly number[];
  stats: SessionStats;
  totalMemoryBytes: number;
  medianFrameMS: number | undefined;
  sampleWidth: number;
  sampleHeight: number;
  outputWidth: number;
  outputHeight: number;
}

/** 仅在性能面板展开时刷新 DOM 读数，避免关闭状态下无效 DOM 写入。 */
export function updateRenderInfoPopover(panel: HTMLElement, info: RenderInfoSnapshot): void {
  if (!panel.matches(":popover-open")) return;
  const [x, y, z] = info.windowSize;
  element("render-info-tier").textContent = info.tierName;
  element("render-info-near").textContent = `${info.settings.nearRadius} 区块`;
  element("render-info-far").textContent = `${info.settings.farRadius} 区块`;
  element("render-info-window").textContent = `${x}×${z}×${y} 方块`;
  element("render-info-sections").textContent = String(info.stats.sections);
  element("render-info-regions").textContent = `${info.stats.loaded} / ${info.stats.wanted}`;
  element("render-info-pending").textContent = `${info.stats.pending} / ${info.stats.failed}`;
  element("render-info-objects").textContent = String(info.stats.objects);
  element("render-info-unknown").textContent = String(info.stats.unknownBlocks);
  element("render-info-bytes").textContent = `${(info.stats.bytes / 1024 ** 2).toFixed(1)} MiB`;
  element("render-info-pool").textContent = `${(info.stats.usedBytes / 1024 ** 2).toFixed(1)} MiB`;
  element("render-info-memory").textContent = `${(info.totalMemoryBytes / 1024 ** 2).toFixed(1)} MiB`;
  element("render-info-time").textContent =
    info.medianFrameMS === undefined ? "—" : `${info.medianFrameMS.toFixed(2)} ms`;
  element("render-info-pixels").textContent =
    info.outputWidth !== info.sampleWidth || info.outputHeight !== info.sampleHeight
      ? `${info.sampleWidth} × ${info.sampleHeight} → ${info.outputWidth} × ${info.outputHeight}`
      : `${info.sampleWidth} × ${info.sampleHeight}`;
}

export const TIER_NAMES: Record<Tier, string> = {
  voxel: "体素渲染器",
  basic: "基础渲染器",
  shading: "光影渲染器",
  accumulation: "累积渲染器",
};
