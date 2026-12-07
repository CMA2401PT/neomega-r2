import { meshCellBounds } from "../scene/mesh.ts";
import type { ObjectDescriptor, ObjectReference, RenderRecipe, Vec3 } from "../contracts.ts";
import type { ObjectRegistry } from "./registry.ts";

interface AtlasImage {
  x: number;
  y: number;
  w: number;
  h: number;
  width: number;
  height: number;
  refs: number;
  name: string | Uint8Array;
}

interface StoredObject {
  region: string;
  descriptor: ObjectDescriptor;
  reference: ObjectReference;
  recipe: RenderRecipe;
  image: AtlasImage;
  slots: Array<{ slot: number; id: number }>;
}

/** 贴图上传载荷：区分原始 RGBA 像素与已解码图片，消除“两者皆空”的非法状态。 */
export type ObjectImageSource =
  | { kind: "pixels"; data: Uint8Array<ArrayBuffer> }
  | { kind: "image"; image: HTMLImageElement };

export interface ObjectImageUpload {
  x: number;
  y: number;
  width: number;
  height: number;
  source: ObjectImageSource;
}

/** 包围盒用世界坐标，部件几何仍保留在对象自己的坐标系中。 */
function objectReference(descriptor: ObjectDescriptor, recipe: RenderRecipe, ids: number[]): ObjectReference {
  const bounds = "mesh" in recipe
    ? meshCellBounds(recipe.mesh, descriptor.position)
    : recipe.bounds.map((p) => p.map((v, i) => v + descriptor.position[i]));
  return {
    key: descriptor.key,
    owner: descriptor.position,
    replace: !!descriptor.replace,
    bounds,
    mesh: "mesh" in recipe ? recipe.mesh : undefined,
    ids,
  };
}

/** 半开包围盒覆盖的格子不变时，移动只需要上传位姿。替换本格的对象还需比较它覆盖的本体。 */
function sameCells(a: ObjectReference, b: ObjectReference): boolean {
  return (
    a.replace === b.replace &&
    (!a.replace || a.owner.every((v, i) => Math.floor(v) === Math.floor(b.owner[i]))) &&
    a.bounds[0].every((v, i) => Math.floor(v) === Math.floor(b.bounds[0][i])) &&
    a.bounds[1].every((v, i) => Math.ceil(v) === Math.ceil(b.bounds[1][i]))
  );
}

const SIDE = 2048,
  TILE = 64,
  GRID = SIDE / TILE,
  SLOTS = 4096,
  STRIDE = 48;

/** 管理活动部件与私有贴图；候选格只保存实例句柄，句柄代数避免卸载后的旧引用指向新对象。 */
export interface ObjectUploads {
  image(upload: ObjectImageUpload): void;
  rows(data: Float32Array<ArrayBuffer>, height: number): void;
  dispose(): void;
}

export class ObjectStore {
  private readonly uploads: ObjectUploads;
  private readonly objects = new Map<string, StoredObject>();
  private readonly regions = new Map<string, Set<string>>();
  private readonly images = new Map<string | Uint8Array, AtlasImage>();
  private readonly tiles = new Uint8Array(GRID * GRID);
  private readonly free = Array.from({ length: SLOTS }, (_, i) => SLOTS - 1 - i);
  private readonly generations = new Uint32Array(SLOTS);
  private readonly data = new Float32Array(SLOTS * STRIDE);
  private highWaterSlot = 0;
  private tableDirty = false;
  // 对象增删、移动或更换外观时递增。
  version = 0;
  /** 宿主可整体关闭对象绘制；undefined 视为开启。 */
  enabled: boolean | undefined;
  disposed = false;
  readonly textureBytes: number;

  constructor(uploads: ObjectUploads) {
    this.uploads = uploads;
    this.textureBytes = this.data.byteLength + SIDE * SIDE * 4;
  }

  get count(): number {
    return this.objects.size;
  }

  get imageCount(): number {
    return this.images.size;
  }

  get usedTiles(): number {
    let used = 0;
    for (let i = 0; i < this.tiles.length; i++) used += this.tiles[i];
    return used;
  }

  /** 根据 GPU 拾取返回的 slot 编号反查对象键与原点坐标。 */
  findBySlot(slot: number): { key: string; position: Vec3 } | null {
    for (const object of this.objects.values()) {
      if (object.slots.some((part) => part.slot === slot)) {
        return { key: object.descriptor.key, position: object.descriptor.position };
      }
    }
    return null;
  }

  /** 在提交对象时分配图集空间。同尺寸的独占旧图可就地替换，即使图集已满也能改字。 */
  private uploadImage(
    name: AtlasImage["name"],
    width: number,
    height: number,
    source: ObjectImageSource,
    previous?: AtlasImage,
  ): AtlasImage {
    const w = Math.ceil(width / TILE),
      h = Math.ceil(height / TILE);
    if (previous?.refs === 1 && previous.w === w && previous.h === h) {
      this.uploads.image({ x: previous.x * TILE, y: previous.y * TILE, width, height, source });
      this.images.delete(previous.name);
      // 新部件先接手这块图集，随后撤下旧部件时会释放旧引用。
      Object.assign(previous, { width, height, name });
      previous.refs++;
      this.images.set(name, previous);
      return previous;
    }
    let found: { x: number; y: number; w: number; h: number } | null = null;
    for (let y = 0; y <= GRID - h && !found; y++)
      for (let x = 0; x <= GRID - w && !found; x++) {
        let free = true;
        for (let dy = 0; dy < h; dy++)
          for (let dx = 0; dx < w; dx++) if (this.tiles[x + dx + GRID * (y + dy)]) free = false;
        if (free) found = { x, y, w, h };
      }
    if (!found) throw Error("特殊对象贴图空间不足");
    const { x, y } = found;
    this.uploads.image({ x: x * TILE, y: y * TILE, width, height, source });
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) this.tiles[x + dx + GRID * (y + dy)] = 1;
    const cached = { ...found, width, height, refs: 1, name };
    this.images.set(name, cached);
    return cached;
  }

  /**
   * [Contract] 1) 异步工厂/解码返回前须用 current() 与 regions.get(region) === members 防过期写入;
   * 2) 同一 key 跨区移动时转移归属，旧区撤回不得删除已转移对象; 3) 仅当格子覆盖变化或为网格时触发 invalidate。
   */
  async setRegion(
    region: string,
    descriptors: ObjectDescriptor[],
    registry: ObjectRegistry,
    invalidate?: (reference: ObjectReference) => void,
    current: () => boolean = () => true,
  ): Promise<boolean> {
    if (this.disposed) throw new DOMException("对象来源已关闭", "AbortError");
    const version = this.version;
    const members = new Set(this.regions.get(region));
    this.regions.set(region, members);
    const wanted = new Set(descriptors.map((d) => d.key));
    for (const name of members) if (!wanted.has(name)) this.remove(name, invalidate);

    for (const descriptor of descriptors) {
      const old = this.objects.get(descriptor.key);
      if (
        old &&
        old.descriptor.kind === descriptor.kind &&
        old.descriptor.appearanceKey === descriptor.appearanceKey &&
        (descriptor.appearanceKey !== undefined || Object.is(old.descriptor.data, descriptor.data))
      ) {
        // 新区域的快照可能先到；转移归属后，旧区域的撤回只能删除它仍拥有的对象。
        if (old.region !== region) {
          this.regions.get(old.region)?.delete(descriptor.key);
          members.add(descriptor.key);
          old.region = region;
        }
        if (
          descriptor.position.every((v, i) => v === old.descriptor.position[i]) &&
          !!descriptor.replace === !!old.descriptor.replace
        )
          continue;
        const previous = old.reference;
        old.descriptor = { ...descriptor, position: [...descriptor.position] };
        old.reference = objectReference(old.descriptor, old.recipe, previous.ids);
        if (previous.mesh || !sameCells(previous, old.reference)) {
          invalidate?.(previous);
          invalidate?.(old.reference);
        }
        this.version++;
        continue;
      }

      const snapshot: ObjectDescriptor = { ...descriptor, position: [...descriptor.position] };
      const recipe = await registry.create(snapshot);
      if (!current() || this.regions.get(region) !== members) return this.version !== version;
      const texture = recipe.texture;
      let name: AtlasImage["name"];
      let uploadWidth = 0;
      let uploadHeight = 0;
      let uploadSource: ObjectImageSource | undefined;

      if (texture.url !== undefined) {
        name = texture.url;
        if (!this.images.has(name)) {
          const decoded = new Image();
          decoded.src = texture.url;
          await decoded.decode();
          if (!current() || this.regions.get(region) !== members) return this.version !== version;
          uploadWidth = decoded.width;
          uploadHeight = decoded.height;
          uploadSource = { kind: "image", image: decoded };
        }
      } else if ("renderPixels" in texture) {
        name = texture.cacheKey;
        if (!this.images.has(name)) {
          const raw = await texture.renderPixels();
          if (!current() || this.regions.get(region) !== members) return this.version !== version;
          uploadWidth = texture.width;
          uploadHeight = texture.height;
          uploadSource = { kind: "pixels", data: new Uint8Array(raw) };
        }
      } else {
        name = texture.cacheKey ?? texture.pixels;
        if (!this.images.has(name)) {
          uploadWidth = texture.width;
          uploadHeight = texture.height;
          uploadSource = {
            kind: "pixels",
            data: texture.pixels instanceof Uint8Array && texture.pixels.buffer instanceof ArrayBuffer
              ? (texture.pixels as Uint8Array<ArrayBuffer>)
              : new Uint8Array(texture.pixels),
          };
        }
      }

      // 异步准备期间对象可能已卸载。就绪后再一起替换贴图和部件。
      const installed = this.objects.get(snapshot.key);
      if (("mesh" in recipe ? 1 : recipe.parts.length) > this.free.length + (installed?.slots.length ?? 0))
        throw Error("特殊对象部件空间不足");
      let image = this.images.get(name);
      if (image) image.refs++;
      else {
        if (!uploadSource) throw Error("内部错误：缺少待上传对象贴图源");
        image = this.uploadImage(name, uploadWidth, uploadHeight, uploadSource, installed?.image);
      }
      if (installed) this.remove(snapshot.key, invalidate);
      const slots = this.allocateParts(recipe, image);
      const reference = objectReference(snapshot, recipe, slots.map((part) => part.id));
      this.objects.set(snapshot.key, { region, descriptor: snapshot, reference, recipe, image, slots });
      members.add(descriptor.key);
      invalidate?.(reference);
      this.version++;
    }
    return this.version !== version;
  }

  /**
   * [Contract] 实例句柄编码 (0x80000000 | (generation << 12) | slot) 与槽步长 STRIDE=48、SIDE=2048
   * 必须与 shaders/objects.glsl 及 scene/mesh.ts 严格同步。
   */
  private allocateParts(recipe: RenderRecipe, image: AtlasImage): StoredObject["slots"] {
    const slots: StoredObject["slots"] = [];
    this.tableDirty = true;
    // 静态网格整体占一个材质和拾取槽，三角形数据由准备线程写入区域池。
    for (const part of "mesh" in recipe ? [null] : recipe.parts) {
      const slot = this.free.pop();
      if (slot === undefined) throw Error("特殊对象部件空间不足");
      const generation = ++this.generations[slot];
      slots.push({
        slot,
        id: (0x80000000 | (generation << 12) | slot) >>> 0,
      });
      this.highWaterSlot = Math.max(this.highWaterSlot, slot + 1);
      const at = slot * STRIDE;
      this.data[at + 19] = generation;
      if (!part) {
        this.data[at + 24] = image.x * TILE;
        this.data[at + 25] = image.y * TILE;
        this.data[at + 26] = image.width;
        this.data[at + 27] = image.height;
        continue;
      }
      this.data[at + 16] = part.minimum[0];
      this.data[at + 17] = part.minimum[1];
      this.data[at + 18] = part.minimum[2];
      this.data[at + 20] = part.maximum[0];
      this.data[at + 21] = part.maximum[1];
      this.data[at + 22] = part.maximum[2];
      this.data[at + 23] = part.unlitFaces ?? 0;
      for (let face = 0; face < 6; face++) {
        const uv = part.faces[face];
        const base = at + 24 + face * 4;
        this.data[base] = (image.x * TILE + uv[0]) / SIDE;
        this.data[base + 1] = (image.y * TILE + uv[1]) / SIDE;
        this.data[base + 2] = uv[2] / SIDE;
        this.data[base + 3] = uv[3] / SIDE;
      }
    }
    return slots;
  }

  remove(name: string, invalidate?: (reference: ObjectReference) => void): void {
    const object = this.objects.get(name);
    if (!object) return;
    this.regions.get(object.region)?.delete(name);
    for (const { slot } of object.slots) {
      this.data[slot * STRIDE + 19] = 0;
      this.free.push(slot);
    }
    this.tableDirty = true;
    this.releaseImage(object.image);
    this.objects.delete(name);
    invalidate?.(object.reference);
    this.version++;
  }

  private releaseImage(image: AtlasImage): void {
    if (--image.refs === 0) {
      for (let y = 0; y < image.h; y++)
        for (let x = 0; x < image.w; x++) this.tiles[image.x + x + GRID * (image.y + y)] = 0;
      this.images.delete(image.name);
    }
  }

  /** 撤下此区域仍拥有的对象，同时通知所有覆盖过的区域刷新候选。 */
  removeRegion(key: string, invalidate?: (reference: ObjectReference) => void): boolean {
    const version = this.version;
    for (const name of this.regions.get(key) ?? []) this.remove(name, invalidate);
    this.regions.delete(key);
    return this.version !== version;
  }

  references(animatedOnly = false): ObjectReference[] {
    const out: ObjectReference[] = [];
    for (const { recipe, reference } of this.objects.values()) {
      if (!animatedOnly || (!("mesh" in recipe) && recipe.animated !== false)) out.push(reference);
    }
    return out;
  }

  /** 热路径：原地写入各动画部件的逆位姿矩阵，零临时数组分配。 */
  update(time: number, origin: number[]): void {
    const ox = origin[0],
      oy = origin[1],
      oz = origin[2];
    for (const { descriptor, recipe, slots } of this.objects.values()) {
      if ("mesh" in recipe) continue;
      this.tableDirty = true;
      const dx = descriptor.position[0] - ox,
        dy = descriptor.position[1] - oy,
        dz = descriptor.position[2] - oz;
      for (let i = 0; i < slots.length; i++) {
        const { axes, position, scale = 1 } = recipe.pose(time, i);
        const invScale = 1 / scale;
        const sx = position[0] + dx,
          sy = position[1] + dy,
          sz = position[2] + dz;
        const a0 = axes[0],
          a1 = axes[1],
          a2 = axes[2];
        const at = slots[i].slot * STRIDE;
        this.data[at] = a0[0] * invScale;
        this.data[at + 1] = a1[0] * invScale;
        this.data[at + 2] = a2[0] * invScale;
        this.data[at + 3] = 0;
        this.data[at + 4] = a0[1] * invScale;
        this.data[at + 5] = a1[1] * invScale;
        this.data[at + 6] = a2[1] * invScale;
        this.data[at + 7] = 0;
        this.data[at + 8] = a0[2] * invScale;
        this.data[at + 9] = a1[2] * invScale;
        this.data[at + 10] = a2[2] * invScale;
        this.data[at + 11] = 0;
        this.data[at + 12] = -(a0[0] * sx + a0[1] * sy + a0[2] * sz) * invScale;
        this.data[at + 13] = -(a1[0] * sx + a1[1] * sy + a1[2] * sz) * invScale;
        this.data[at + 14] = -(a2[0] * sx + a2[1] * sy + a2[2] * sz) * invScale;
        this.data[at + 15] = 1;
      }
    }
    if (this.highWaterSlot && this.tableDirty) {
      this.tableDirty = false;
      const height = Math.ceil((this.highWaterSlot * 12) / 1024);
      this.uploads.rows(this.data.subarray(0, 1024 * height * 4), height);
    }
  }

  clear(): void {
    for (const name of [...this.objects.keys()]) this.remove(name);
    this.regions.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.uploads.dispose();
  }
}
