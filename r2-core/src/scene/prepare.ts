import { registerMesh, TRIANGLE } from "./mesh.ts";
import {
  cellIndex,
  decodeRegion,
  hashSections,
  MIXED,
  modelOf,
  packSection,
  REGION_BLOCKS,
  regionKey,
  unpack,
  unpackInto,
  WORLD_MAX_Y,
  WORLD_MIN_Y,
} from "./codec.ts";
import type {
  ObjectReference,
  PreparationCatalog,
  PreparedR2Region,
  SourceR2Region,
  SourceSubchunk,
} from "../contracts.ts";

export { decodeRegion, hashSections, modelOf, regionKey, unpack };

const sectionKey = (p: number[]) => p.join("/");

class Words {
  data = new Uint32Array(4096);
  length = 1;
  relocations: number[] = [];
  append(values: ArrayLike<number>): number {
    const at = this.length;
    this.length += values.length;
    if (this.length > this.data.length) {
      const next = new Uint32Array(Math.max(this.length, this.data.length * 2));
      next.set(this.data);
      this.data = next;
    }
    this.data.set(values, at);
    return at;
  }
}

function empty(position: number[]): SourceSubchunk {
  return {
    position,
    bits: 0,
    palette: new Uint32Array([0]),
    words: new Uint32Array(),
  };
}

/** 只替换已准备好实例的本体；同 section 的其他方块保留原值。 */
function replaceCells(section: SourceSubchunk, indices: number[], cells: Uint32Array): SourceSubchunk {
  unpackInto(section, cells);
  for (const i of indices) cells[i] = 0;
  return { ...section, ...packSection(cells) };
}

function brickBuffers({ models }: Pick<PreparationCatalog, "models">) {
  const modelTags = new Uint32Array(models.length);
  for (let id = 0; id < models.length; id++) modelTags[id] = models[id].kind <= 1 ? id : MIXED;
  return { modelTags, cellMasks: new Uint32Array(128), tags: new Uint32Array(64) };
}

/**
 * [Contract] 1) 顺序复用 buffers.cellMasks(128) 与 tags(64)，调用方 append 后立即复制;
 * 2) 仅 kind<=1 完整立方体参与均匀合并（kind=3 镂空立方体记为 MIXED）; 3) XZY 小块布局须与 ray.glsl 同步。
 */
export function describeBricks(
  cells: Uint32Array,
  parts: Map<number, number[]> | undefined,
  catalog: Pick<PreparationCatalog, "models">,
  buffers = brickBuffers(catalog),
) {
  const { modelTags, cellMasks, tags } = buffers;
  const brickMask = [0, 0];
  for (let b = 0; b < 64; b++) {
    const bx = (b >> 4) * 4,
      bz = ((b >> 2) & 3) * 4,
      by = (b & 3) * 4;
    let tag = modelTags[cells[cellIndex(bx, by, bz)]];
    for (let half = 0; half < 2; half++) {
      let mask = 0;
      for (let bit = 0; bit < 32; bit++) {
        const c = half * 32 + bit;
        const i = cellIndex(bx + (c >> 4), by + (c & 3), bz + ((c >> 2) & 3));
        const id = cells[i],
          attached = parts?.has(i);
        if (id !== 0 || attached) mask |= 1 << bit;
        if (attached || modelTags[id] !== tag) tag = MIXED;
      }
      cellMasks[b * 2 + half] = mask;
    }
    tags[b] = tag;
    if (tag !== 0) brickMask[b >> 5] |= 1 << (b & 31);
  }
  brickMask[0] >>>= 0;
  brickMask[1] >>>= 0;
  const uniform = tags.every((v) => v === tags[0]) ? tags[0] : MIXED;
  return { cellMasks, tags, brickMask, uniform };
}

/**
 * [Contract] 1) aux 固定 [128 cellMasks, 64 tags, 1 partsAt, palette] 与 7 字 header，须与 region-directory.ts 和 ray.glsl 同步;
 * 2) 解包/替换/小块分类顺序复用临时 cells，pool.append 负责拷贝; 3) 仅本区三角面句柄加入 relocations。
 */
export function prepareRegion({
  x,
  z,
  regions,
  catalog,
  objects = [],
}: {
  x: number;
  z: number;
  regions: Map<string, SourceR2Region>;
  catalog: PreparationCatalog;
  objects?: ObjectReference[];
}): PreparedR2Region {
  const started = performance.now(),
    source = regions.get(regionKey(x, z));
  if (!source) throw Error("缺少源 r2region " + regionKey(x, z));
  const cells = new Uint32Array(4096);
  const sections = new Map<string, SourceSubchunk>(),
    fragments = new Map<string, Map<number, number[]>>(),
    replacements = new Map<string, number[]>();
  for (const section of source.sections) sections.set(sectionKey(section.position), section);
  const ensure = (position: number[]): Map<number, number[]> => {
    const key = sectionKey(position);
    if (!sections.has(key)) sections.set(key, empty(position));
    let list = fragments.get(key);
    if (!list) {
      list = new Map();
      fragments.set(key, list);
    }
    return list;
  };
  const inside = (p: number[]) =>
    Math.floor(p[0] / REGION_BLOCKS) === x &&
    Math.floor(p[2] / REGION_BLOCKS) === z &&
    p[1] >= WORLD_MIN_Y &&
    p[1] < WORLD_MAX_Y;
  const cellParts = (p: number[]): number[] => {
    const position = [Math.floor(p[0] / 16), Math.floor(p[1] / 16), Math.floor(p[2] / 16)];
    const list = ensure(position);
    const cell = cellIndex(((p[0] % 16) + 16) % 16, ((p[1] % 16) + 16) % 16, ((p[2] % 16) + 16) % 16);
    let entries = list.get(cell);
    if (!entries) {
      entries = [];
      list.set(cell, entries);
    }
    return entries;
  };
  // 模型目录中的最大越界距离决定来源范围，接口不假定模型最多只跨一格。
  const halo = Math.ceil(catalog.fragmentReach / REGION_BLOCKS);
  for (let dz = -halo; dz <= halo; dz++)
    for (let dx = -halo; dx <= halo; dx++)
      for (const section of regions.get(regionKey(x + dx, z + dz))?.sections || []) {
        if (!section.palette.some((id) => catalog.models[id].fragments?.length)) continue;
        unpackInto(section, cells);
        for (let i = 0; i < 4096; i++)
          for (const part of catalog.models[cells[i]].fragments || []) {
            const target = [
              section.position[0] * 16 + (i >> 8) + part.offset[0],
              section.position[1] * 16 + (i & 15) + part.offset[1],
              section.position[2] * 16 + ((i >> 4) & 15) + part.offset[2],
            ];
            if (inside(target)) cellParts(target).push(part.model);
          }
      }
  const pool = new Words();
  for (const object of objects) {
    const [low, high] = object.bounds;
    // 只枚举当前区域内的交集，大对象跨越区域时不会重复遍历整个包围盒。
    const x0 = Math.max(x * REGION_BLOCKS, Math.floor(low[0])),
      x1 = Math.min((x + 1) * REGION_BLOCKS, Math.ceil(high[0]));
    const y0 = Math.max(WORLD_MIN_Y, Math.floor(low[1])),
      y1 = Math.min(WORLD_MAX_Y, Math.ceil(high[1]));
    const z0 = Math.max(z * REGION_BLOCKS, Math.floor(low[2])),
      z1 = Math.min((z + 1) * REGION_BLOCKS, Math.ceil(high[2]));
    if (object.mesh && x0 < x1 && z0 < z1) {
      registerMesh({
        mesh: object.mesh,
        owner: object.owner,
        handle: object.ids[0],
        regionX: x,
        regionZ: z,
        append: (words) => pool.append(words),
        cellParts,
      });
    } else if (!object.mesh && x0 < x1 && z0 < z1)
      for (let cz = z0; cz < z1; cz++)
        for (let cy = y0; cy < y1; cy++)
          for (let cx = x0; cx < x1; cx++) cellParts([cx, cy, cz]).push(...object.ids);
    if (object.replace && inside(object.owner)) {
      const position = [
        Math.floor(object.owner[0] / 16),
        Math.floor(object.owner[1] / 16),
        Math.floor(object.owner[2] / 16),
      ];
      const key = sectionKey(position);
      let list = replacements.get(key);
      if (!list) {
        list = [];
        replacements.set(key, list);
      }
      list.push(
        cellIndex(
          ((Math.floor(object.owner[0]) % 16) + 16) % 16,
          ((Math.floor(object.owner[1]) % 16) + 16) % 16,
          ((Math.floor(object.owner[2]) % 16) + 16) % 16,
        ),
      );
    }
  }
  const headers: number[] = [],
    stats = {
      sections: 0,
      fragmentReferences: 0,
      unknown: source.unknown,
    };
  const buffers = sections.size ? brickBuffers(catalog) : undefined;
  for (const [key, original] of sections) {
    const replaced = replacements.get(key);
    const section = replaced ? replaceCells(original, replaced, cells) : original,
      parts = fragments.get(key);
    stats.sections++;
    const position = section.position,
      index = position[0] - x * 8 + 8 * (position[1] + 4 + 32 * (position[2] - z * 8));
    unpackInto(section, cells);
    const bricks = describeBricks(cells, parts, catalog, buffers);
    if (bricks.uniform !== MIXED) {
      headers.push(index, 0, 0, 0, 0, 0, bricks.uniform);
      continue;
    }
    // 附加块按 [格子掩码 128 字, 小块标签 64 字, 片段表地址, 调色板] 排列，着色器由附加块地址推出调色板地址。
    const aux = pool.append(bricks.cellMasks);
    pool.append(bricks.tags);
    const partsAt = pool.append([0]);
    pool.append(section.palette);
    if (parts) {
      const offsets = new Uint32Array(4096);
      for (const [cell, ids] of parts) {
        offsets[cell] = pool.append([ids.length, ...ids]);
        // 面记录位于本区域的池中，随区域一起重定位。模型编号和对象句柄是全局的。
        for (let i = 0; i < ids.length; i++)
          if ((ids[i] >>> 30) === (TRIANGLE >>> 30)) pool.relocations.push(offsets[cell] + 1 + i);
        stats.fragmentReferences += ids.length;
      }
      const at = pool.append(offsets);
      for (const cell of parts.keys()) pool.relocations.push(at + cell);
      pool.data[partsAt] = at;
      pool.relocations.push(partsAt);
    }
    headers.push(
      index,
      aux,
      pool.append(section.words),
      section.bits,
      bricks.brickMask[0],
      bricks.brickMask[1],
      MIXED,
    );
  }
  return {
    key: regionKey(x, z),
    x,
    z,
    words: pool.data.slice(0, pool.length),
    headers: new Uint32Array(headers),
    relocations: new Uint32Array(pool.relocations),
    stats: { ...stats, prepareMS: performance.now() - started },
  };
}
