import type { Model, SourceR2Region, SourceSubchunk, Vec3 } from "../contracts.ts";

/** TLP4 区域传输二进制头魔数（ASCII "TLP4" 小端）。 */
export const REGION_MAGIC = 0x34504c54;
/** 层次目录与小块标签使用的“混合/非均匀”哨兵值，须与 ray.glsl 保持一致。 */
export const MIXED = 0xffffffff;

export const REGION_BLOCKS = 128;
export const WORLD_MIN_Y = -64;
export const WORLD_MAX_Y = 448;
export const WORLD_HEIGHT = WORLD_MAX_Y - WORLD_MIN_Y;

export const regionKey = (x: number, z: number): string => `${x}/${z}`;
export const cellIndex = (x: number, y: number, z: number): number => (x << 8) | (z << 4) | y;

/**
 * [Contract] 1) 唯一近景范围判定：横向欧氏半径 <= radius，纵向钳制 min(radius + 1, 12) 个 section;
 * 2) 归属区域由 position 所在区块整除 8 决定; 3) r2-core / r2-mc / r2-frontend 共用此函数，严禁各写副本。
 */
export function inNearRange(
  position: readonly number[] | Vec3,
  regionX: number,
  regionZ: number,
  center: readonly number[],
  radius: number,
): boolean {
  const cx = Math.floor(position[0] / 16);
  const cy = Math.floor(position[1] / 16);
  const cz = Math.floor(position[2] / 16);
  const vertical = Math.min(radius + 1, 12);
  return (
    Math.floor(cx / 8) === regionX &&
    Math.floor(cz / 8) === regionZ &&
    (cx - center[0]) ** 2 + (cz - center[2]) ** 2 <= radius * radius &&
    Math.abs(cy - center[1]) <= vertical
  );
}

/** 计算模型目录中跨格片段的最远伸出格数（用于计算 halo 圈数）。 */
export function computeFragmentReach(models: readonly Model[]): number {
  let reach = 0;
  for (const model of models) {
    if (!model.fragments) continue;
    for (const part of model.fragments) {
      for (const delta of part.offset) {
        const abs = Math.abs(delta);
        if (abs > reach) reach = abs;
      }
    }
  }
  return reach;
}

/** 在按哈希升序的 [hash, model] 表中二分查找；表外的哈希返回 undefined。 */
export function modelOf(states: Uint32Array, hash: number): number | undefined {
  let lo = 0,
    hi = states.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1,
      value = states[mid * 2];
    if (value === hash) return states[mid * 2 + 1];
    if (value < hash) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

/** 将 4096 项 XZY 格表压缩为调色板 + 位打包字数组。 */
export function packSection(
  cells: Uint32Array,
): { bits: number; palette: Uint32Array; words: Uint32Array } {
  const palette: number[] = [];
  const lookup = new Map<number, number>();
  for (let i = 0; i < 4096; i++) {
    const id = cells[i];
    if (!lookup.has(id)) {
      lookup.set(id, palette.length);
      palette.push(id);
    }
  }
  const bits = palette.length === 1 ? 0 : Math.max(1, Math.ceil(Math.log2(palette.length)));
  const per = bits ? Math.floor(32 / bits) : 0;
  const words = new Uint32Array(bits ? Math.ceil(4096 / per) : 0);
  if (bits) {
    for (let i = 0; i < 4096; i++) {
      const index = lookup.get(cells[i]) ?? 0;
      words[Math.floor(i / per)] |= index << ((i % per) * bits);
    }
  }
  return { bits, palette: new Uint32Array(palette), words };
}

/**
 * [Contract] 1) 校验 TLP4 魔数、4 字节对齐与子区块切片边界; 2) 零拷贝返回与输入共享内存的 subarray 视图;
 * 3) 格式规范以 r2-core/README.md「区域编码」为唯一事实源。
 */
export function* hashSections(buffer: ArrayBuffer): Generator<SourceSubchunk> {
  if (buffer.byteLength < 8 || buffer.byteLength % 4 !== 0) {
    throw Error("无法识别区块数据格式");
  }
  const data = new Uint32Array(buffer);
  if (data[0] !== REGION_MAGIC) throw Error("无法识别区块数据格式");
  let p = 2;
  const sectionCount = data[1];
  for (let n = 0; n < sectionCount; n++) {
    if (p + 6 > data.length) throw Error("区块数据不完整");
    const position = [data[p++] | 0, data[p++] | 0, data[p++] | 0];
    const bits = data[p++],
      count = data[p++],
      length = data[p++];
    if (p + count + length > data.length) throw Error("区块数据越界");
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
  const sections = Array.from(hashSections(buffer), (section) => ({
    ...section,
    palette: section.palette.map((hash) => {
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

/** 热路径复用外部 4096 长度临时数组零分配解包。 */
export function unpackInto({ bits, palette, words }: SourceSubchunk, cells: Uint32Array): Uint32Array {
  const perWord = bits ? Math.floor(32 / bits) : 0;
  const mask = (1 << bits) - 1;
  if (!bits || perWord <= 0) return cells.fill(palette[0] ?? 0);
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
