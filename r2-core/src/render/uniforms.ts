import { frameExposure, type RenderOptions } from "./options.ts";
import { cameraBasis, cameraSpan } from "./camera.ts";
import { mod, SIZE } from "./region-directory.ts";
import type { Camera, Catalog } from "../contracts.ts";

/** Uniform 保留槽位：62 为分块原点 tileOrigin，63 为 [history, writeDepth]，须与 dispatch.comp & ray.glsl 同步。 */
export const SLOT_TILE_ORIGIN = 62;
export const SLOT_FLAGS = 63;

export type FrameParams = RenderOptions & {
  bounces?: number;
  jitter?: number[];
  pickPixel?: number[];
  writeDepth?: boolean;
  tileOrigin?: [number, number];
};

export interface FrameUniformContext {
  worldOrigin: readonly number[];
  worldSize: readonly number[];
  hasWorld: boolean;
  catalog: Catalog;
  objectsEnabled: boolean;
}

const DEFAULT_SUN = [0.45, 0.62, 0.3] as const;
const WHITE = [1, 1, 1] as const;
const ZERO2 = [0, 0] as const;
const DEFAULT_JITTER = [0, 0, 1] as const;

/**
 * [Contract] 1) 热路径复用调用方传入的 256 项 Float32Array，零临时数组/大字典分配;
 * 2) 校验 slots.length <= 62 防止覆盖保留槽 62(tileOrigin) 与 63(history/writeDepth);
 * 3) 返回当帧自动/手动曝光值。
 */
export function packFrameUniforms(
  out: Float32Array<ArrayBuffer>,
  slots: readonly string[],
  camera: Camera,
  o: FrameParams,
  ctx: FrameUniformContext,
  history: boolean,
  sampleIndex: number,
): number {
  if (slots.length > SLOT_TILE_ORIGIN) {
    throw Error(`着色器 Uniform 槽位数量 (${slots.length}) 超过上限 ${SLOT_TILE_ORIGIN}`);
  }
  out.fill(0);
  const { right, up, forward } = cameraBasis(camera);
  const origin = ctx.worldOrigin;
  const sun = o.sun ?? DEFAULT_SUN;
  const sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
  const sunColor = o.sunColor ?? WHITE;
  const directLight = o.directLight ?? WHITE;
  const skyLight = o.skyLight ?? WHITE;
  const pickPixel = o.pickPixel ?? ZERO2;
  const jitter = o.jitter ?? DEFAULT_JITTER;
  const span = cameraSpan(camera);
  const fog = o.fog ?? (ctx.hasWorld ? Math.min(ctx.worldSize[0], ctx.worldSize[2]) / 2 : 1e9);

  for (let i = 0; i < slots.length; i++) {
    const base = i * 4;
    switch (slots[i]) {
      case "uCamera":
        out[base] = camera.position[0] - origin[0];
        out[base + 1] = camera.position[1] - origin[1];
        out[base + 2] = camera.position[2] - origin[2];
        break;
      case "uRight":
        out[base] = right[0];
        out[base + 1] = right[1];
        out[base + 2] = right[2];
        break;
      case "uUp":
        out[base] = up[0];
        out[base + 1] = up[1];
        out[base + 2] = up[2];
        break;
      case "uForward":
        out[base] = forward[0];
        out[base + 1] = forward[1];
        out[base + 2] = forward[2];
        break;
      case "uSpan":
        out[base] = span;
        break;
      case "uOrtho":
        out[base] = +(camera.ortho !== undefined);
        break;
      case "uSize":
        out[base] = ctx.worldSize[0];
        out[base + 1] = ctx.worldSize[1];
        out[base + 2] = ctx.worldSize[2];
        break;
      case "uHasWorld":
        out[base] = +ctx.hasWorld;
        break;
      case "uViewport":
        out[base] = o.width;
        out[base + 1] = o.height;
        break;
      case "uFrame":
        out[base] = sampleIndex;
        break;
      case "uSun":
        out[base] = sun[0] / sunLen;
        out[base + 1] = sun[1] / sunLen;
        out[base + 2] = sun[2] / sunLen;
        break;
      case "uSunColor":
        out[base] = sunColor[0];
        out[base + 1] = sunColor[1];
        out[base + 2] = sunColor[2];
        break;
      case "uAutoSunColor":
        out[base] = +(o.autoSunColor ?? true);
        break;
      case "uDirectLight":
        out[base] = directLight[0];
        out[base + 1] = directLight[1];
        out[base + 2] = directLight[2];
        break;
      case "uSkyLight":
        out[base] = skyLight[0];
        out[base + 1] = skyLight[1];
        out[base + 2] = skyLight[2];
        break;
      case "uAirExtinction":
        out[base] = o.airExtinction ?? 0;
        break;
      case "uSolarHaze":
        out[base] = +(o.solarHaze ?? false);
        break;
      case "uCloudShadows":
        out[base] = +(o.cloudShadows ?? false);
        break;
      case "uWorldOrigin":
        out[base] = origin[0];
        out[base + 1] = origin[1];
        out[base + 2] = origin[2];
        break;
      case "uDirectoryOffset":
        out[base] = mod(origin[0], SIZE[0] * 16);
        out[base + 1] = 0;
        out[base + 2] = mod(origin[2], SIZE[2] * 16);
        break;
      case "uOcean":
        out[base] = +(o.ocean !== undefined);
        break;
      case "uOceanHeight":
        out[base] = (o.ocean ?? 0) - origin[1];
        break;
      case "uTime":
        out[base] = o.time ?? 0;
        break;
      case "uPicking":
        out[base] = +!!o.pickPixel;
        break;
      case "uPickPixel":
        out[base] = pickPixel[0];
        out[base + 1] = pickPixel[1];
        break;
      case "uWater":
        out[base] = ctx.catalog.water;
        break;
      case "uWaterGroup":
        out[base] = ctx.catalog.models[ctx.catalog.water]?.group ?? 0;
        break;
      case "uFragments":
        out[base] = +(o.fragments !== false);
        break;
      case "uHierarchy":
        out[base] = +(o.hierarchy !== false);
        break;
      case "uObjectsEnabled":
        out[base] = +(o.objects !== false && ctx.objectsEnabled);
        break;
      case "uDebug":
        out[base] = o.debug ?? 0;
        break;
      case "uBounces":
        out[base] = o.bounces ?? 1;
        break;
      case "uJitter":
        out[base] = jitter[0];
        out[base + 1] = jitter[1];
        out[base + 2] = jitter[2];
        break;
      case "uFog":
        out[base] = fog;
        break;
    }
  }
  if (o.tileOrigin) {
    out[SLOT_TILE_ORIGIN * 4] = o.tileOrigin[0];
    out[SLOT_TILE_ORIGIN * 4 + 1] = o.tileOrigin[1];
  }
  out[SLOT_FLAGS * 4] = +history;
  out[SLOT_FLAGS * 4 + 1] = Number(o.writeDepth ?? false);
  return frameExposure(sun[1] / sunLen, o.exposureEV, o.autoExposure);
}
