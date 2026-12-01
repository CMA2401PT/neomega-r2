import { registerMesh, TRIANGLE } from "./mesh.ts";
import type {
  ObjectReference,
  PreparationCatalog,
  PreparedR2Region,
  SourceR2Region,
  SourceSubchunk,
} from "../contracts.ts";

const MIXED = 0xffffffff;
export const regionKey = (x: number, z: number): string => `${x}/${z}`;
const sectionKey = (p: number[]) => p.join("/"),
  cellIndex = (x: number, y: number, z: number) => (x << 8) | (z << 4) | y;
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
/** 在按哈希升序的 [hash, model] 表中二分查找；表外的哈希返回 undefined。 */
export function modelOf(states: Uint32Array, hash: number): number | undefined {
  let lo = 0, hi = states.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, value = states[mid * 2];
    if (value === hash) return states[mid * 2 + 1];
    if (value < hash) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}
/** 按传输顺序读取子区块。调色板保留状态哈希，数组视图与输入共享内存。 */
export function* hashSections(buffer: ArrayBuffer): Generator<SourceSubchunk> {
  const data = new Uint32Array(buffer);
  if (data[0] !== 0x34504c54) throw Error("无法识别区块数据格式");
  let p = 2;
  for (let n = 0; n < data[1]; n++) {
    const position = [data[p++] | 0, data[p++] | 0, data[p++] | 0];
    const bits = data[p++], count = data[p++], length = data[p++];
    const palette = data.subarray(p, p + count);
    p += count;
    const words = data.subarray(p, p + length);
    p += length;
    yield { position, bits, palette, words };
  }
}

/** 解码传输布局并把调色板的方块哈希换成模型；表外的哈希画成空气并计入 unknown。 */
export function decodeRegion(buffer: ArrayBuffer, states: Uint32Array): SourceR2Region {
  let unknown = 0;
  const sections = Array.from(hashSections(buffer), section => ({
    ...section,
    palette: section.palette.map(hash => {
      const model = modelOf(states, hash);
      if (model === undefined) unknown++;
      return model ?? 0;
    }),
  }));
  return { sections, unknown, bytes: buffer.byteLength };
}
export function unpack(section: SourceSubchunk): Uint32Array {
  return unpackInto(section, new Uint32Array(4096));
}
function unpackInto({ bits, palette, words }: SourceSubchunk, cells: Uint32Array) {
  const perWord = Math.floor(32 / bits), mask = (1 << bits) - 1;
  if (!bits || perWord <= 0) return cells.fill(palette[0]);
  for (let i = 0, wordIndex = 0; i < cells.length; wordIndex++) {
    let word = words[wordIndex];
    const end = Math.min(i + perWord, cells.length);
    while (i < end) {
      cells[i++] = palette[word & mask];
      word >>>= bits;
    }
  }
  return cells;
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
  const palette: number[] = [],
    lookup = new Map<number, number>();
  for (const id of cells)
    if (!lookup.has(id)) {
      lookup.set(id, palette.length);
      palette.push(id);
    }
  const bits = palette.length === 1 ? 0 : Math.ceil(Math.log2(palette.length)),
    per = Math.floor(32 / bits),
    words = new Uint32Array(bits ? Math.ceil(4096 / per) : 0);
  if (bits)
    for (let i = 0; i < 4096; i++)
      words[Math.floor(i / per)] |= lookup.get(cells[i])! << ((i % per) * bits);
  return { ...section, palette: new Uint32Array(palette), words, bits };
}
function brickBuffers({ models }: Pick<PreparationCatalog, "models">) {
  const modelTags = new Uint32Array(models.length);
  for (let id = 0; id < models.length; id++) modelTags[id] = models[id].kind <= 1 ? id : MIXED;
  return { modelTags, cellMasks: new Uint32Array(128), tags: new Uint32Array(64) };
}

/** 把子区块分成 64 个 4×4×4 小块，供着色器用位运算跳过空格。
 * 占用指非空气或带有附加片段；小块内全是同一完整立方体时记下其编号，射线可以整块穿过同一介质。
 * 小块和格子都按 XZY 顺序编号：小块 ((x>>2)*4+(z>>2))*4+(y>>2)，块内 ((x&3)*4+(z&3))*4+(y&3)。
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
        const id = cells[i], attached = parts?.has(i);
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
/** 准备单个目标区域，同时收集相邻来源伸入的片段；片段归属跟随来源，输出归属目标格。 */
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
  // 解包、替换和小块分类顺序使用这组临时数组。区域池在 append 时复制结果。
  const cells = new Uint32Array(4096);
  const sections = new Map<string, SourceSubchunk>(),
    fragments = new Map<string, Map<number, number[]>>(),
    replacements = new Map<string, number[]>();
  for (const section of source.sections)
    sections.set(sectionKey(section.position), section);
  const ensure = (position: number[]) => {
    const key = sectionKey(position);
    if (!sections.has(key)) sections.set(key, empty(position));
    if (!fragments.has(key)) fragments.set(key, new Map());
    return fragments.get(key)!;
  };
  const inside = (p: number[]) =>
    Math.floor(p[0] / 128) === x &&
    Math.floor(p[2] / 128) === z &&
    p[1] >= -64 &&
    p[1] < 448;
  const cellParts = (p: number[]): number[] => {
    const position = p.map((v) => Math.floor(v / 16)),
      list = ensure(position),
      [cx, cy, cz] = p.map((v) => ((v % 16) + 16) % 16),
      cell = cellIndex(cx, cy, cz);
    if (!list.has(cell)) list.set(cell, []);
    return list.get(cell)!;
  };
  // 模型目录中的最大越界距离决定来源范围，接口不假定模型最多只跨一格。
  const halo = Math.ceil(catalog.fragmentReach / 128);
  for (let dz = -halo; dz <= halo; dz++)
    for (let dx = -halo; dx <= halo; dx++)
      for (const raw of regions.get(regionKey(x + dx, z + dz))?.sections ||
        []) {
        const section = raw;
        if (!section.palette.some((id) => catalog.models[id].fragments?.length))
          continue;
        unpackInto(section, cells);
        for (let i = 0; i < 4096; i++)
          for (const part of catalog.models[cells[i]].fragments || []) {
            const owner = [
              raw.position[0] * 16 + (i >> 8),
              raw.position[1] * 16 + (i & 15),
              raw.position[2] * 16 + ((i >> 4) & 15),
            ];
            const target = owner.map((v, a) => v + part.offset[a]);
            if (inside(target)) cellParts(target).push(part.model);
          }
      }
  const pool = new Words();
  for (const object of objects) {
    const [low, high] = object.bounds;
    // 只枚举当前区域内的交集，大对象跨越区域时不会重复遍历整个包围盒。
    const x0 = Math.max(x * 128, Math.floor(low[0])), x1 = Math.min((x + 1) * 128, Math.ceil(high[0]));
    const y0 = Math.max(-64, Math.floor(low[1])), y1 = Math.min(448, Math.ceil(high[1]));
    const z0 = Math.max(z * 128, Math.floor(low[2])), z1 = Math.min((z + 1) * 128, Math.ceil(high[2]));
    if (object.mesh && x0 < x1 && z0 < z1) {
      registerMesh({
        mesh: object.mesh,
        owner: object.owner,
        handle: object.ids[0],
        regionX: x,
        regionZ: z,
        append: words => pool.append(words),
        cellParts,
      });
    } else if (!object.mesh && x0 < x1 && z0 < z1)
      for (let cz = z0; cz < z1; cz++)
        for (let cy = y0; cy < y1; cy++)
          for (let cx = x0; cx < x1; cx++) cellParts([cx, cy, cz]).push(...object.ids);
    if (object.replace && inside(object.owner)) {
      const position = object.owner.map((v) => Math.floor(v / 16)),
        key = sectionKey(position);
      if (!replacements.has(key)) replacements.set(key, []);
      replacements
        .get(key)!
        .push(
          cellIndex(
            ...(object.owner.map((v) => ((Math.floor(v) % 16) + 16) % 16) as [number, number, number]),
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
    const section = replacements.has(key)
        ? replaceCells(original, replacements.get(key)!, cells)
        : original,
      parts = fragments.get(key);
    stats.sections++;
    const position = section.position,
      index =
        position[0] -
        x * 8 +
        8 * (position[1] + 4 + 32 * (position[2] - z * 8));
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
