import { REGION_BLOCKS, regionKey, WORLD_HEIGHT, WORLD_MIN_Y } from "../scene/codec.ts";
import type { RegionCoord } from "../contracts.ts";

export interface WantedRegion extends RegionCoord {
  visible: boolean;
}

export interface WindowPlan {
  center: [number, number, number];
  farCenterChunk: [number, number, number];
  origin: [number, number, number];
  size: [number, number, number];
  signature: string;
  wanted: Map<string, WantedRegion>;
}

/** 判断 r2region (x, z) 是否落入以区块 center 为中心、nearRadius 区块为半径的近景范围。 */
export function isNearRegion(x: number, z: number, center: readonly number[], nearRadius: number): boolean {
  const dx = Math.max(x * 8 - center[0], 0, center[0] - (x * 8 + 7));
  const dz = Math.max(z * 8 - center[2], 0, center[2] - (z * 8 + 7));
  return dx * dx + dz * dz <= nearRadius * nearRadius;
}

/** 区域中心到远景焦点（区块坐标）的欧氏距离，用于由近到远排序订阅和准备。 */
export function regionDistance(entry: RegionCoord, farCenterChunk: readonly number[]): number {
  return Math.hypot(entry.x * 8 + 4 - farCenterChunk[0], entry.z * 8 + 4 - farCenterChunk[2]);
}

/** 纯函数：计算可见窗口、跨格 halo 圈与近景保留区的完整订阅计划。 */
export function computeWindowPlan(
  position: readonly number[],
  nearPosition: readonly number[],
  nearRadius: number,
  farRadius: number,
  fragmentRadius: number,
): WindowPlan {
  const center: [number, number, number] = [
    Math.floor(nearPosition[0] / 16),
    Math.floor(nearPosition[1] / 16),
    Math.floor(nearPosition[2] / 16),
  ];
  const farRegionCenter: [number, number, number] = [
    Math.floor(position[0] / REGION_BLOCKS + 0.5),
    Math.floor(position[1] / REGION_BLOCKS + 0.5),
    Math.floor(position[2] / REGION_BLOCKS + 0.5),
  ];
  const regionRadius = Math.ceil(farRadius / 8);
  const signature = `${center.join("/")}/${farRegionCenter.join("/")}/${nearRadius}/${regionRadius}`;
  // 订阅和显存目录都以 128 格宽的完整区域对齐。
  const side = regionRadius * 2 * REGION_BLOCKS;
  const origin: [number, number, number] = [
    (farRegionCenter[0] - regionRadius) * REGION_BLOCKS,
    WORLD_MIN_Y,
    (farRegionCenter[2] - regionRadius) * REGION_BLOCKS,
  ];
  const wanted = new Map<string, WantedRegion>();
  for (let z = origin[2] / REGION_BLOCKS; z < (origin[2] + side) / REGION_BLOCKS; z++)
    for (let x = origin[0] / REGION_BLOCKS; x < (origin[0] + side) / REGION_BLOCKS; x++)
      wanted.set(regionKey(x, z), { x, z, visible: true });

  // 所有静态模型都可能越界；整个可见窗口外保留 fragmentRadius 圈来源区域。
  for (const value of [...wanted.values()])
    for (let dz = -fragmentRadius; dz <= fragmentRadius; dz++)
      for (let dx = -fragmentRadius; dx <= fragmentRadius; dx++) {
        const x = value.x + dx,
          z = value.z + dz,
          key = regionKey(x, z);
        if (!wanted.has(key)) wanted.set(key, { x, z, visible: false });
      }

  // 地图移到远处时仍保留主相机附近的来源与对象，收起地图无需重新加载对象。
  for (let z = Math.floor((center[2] - nearRadius) / 8); z <= Math.floor((center[2] + nearRadius) / 8); z++)
    for (let x = Math.floor((center[0] - nearRadius) / 8); x <= Math.floor((center[0] + nearRadius) / 8); x++) {
      const key = regionKey(x, z);
      if (isNearRegion(x, z, center, nearRadius) && !wanted.has(key)) {
        wanted.set(key, { x, z, visible: false });
      }
    }

  return {
    center,
    farCenterChunk: [position[0] / 16, position[1] / 16, position[2] / 16],
    origin,
    size: [side, WORLD_HEIGHT, side],
    signature,
    wanted,
  };
}
