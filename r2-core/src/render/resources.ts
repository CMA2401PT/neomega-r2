import { RegionDirectory, SIZE } from "./region-directory.ts";
import type { TextureSet } from "./textures.ts";
import { voxelColors } from "./voxels.ts";
import { ObjectStore } from "../objects/store.ts";

type Extent = [number, number, number];
const usage = () => GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING;

function requireFile(files: Map<string, ArrayBuffer>, name: string): ArrayBuffer {
  const buffer = files.get(name);
  if (!buffer) throw Error("材质包缺少必要文件：" + name);
  return buffer;
}

export class GPUWorld extends RegionDirectory {
  readonly info: GPUTexture;
  readonly tree: GPUTexture;
  pool: GPUBuffer;
  readonly device: GPUDevice;
  constructor(device: GPUDevice, capacityWords: number) {
    super({ capacityWords });
    this.device = device;
    this.info = device.createTexture({
      size: [...SIZE] as Extent,
      dimension: "3d",
      format: "rgba32uint",
      usage: usage(),
    });
    this.tree = device.createTexture({
      size: [...SIZE] as Extent,
      dimension: "3d",
      format: "r32uint",
      mipLevelCount: this.levels.length,
      usage: usage(),
    });
    this.pool = device.createBuffer({
      size: Math.min(capacityWords * 4, 65536),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    this.textureBytes -= capacityWords * 4 - this.pool.size;
  }

  /**
   * [Contract] 1) 区域池动态扩容会销毁旧 GPUBuffer，renderer 通过比较 boundPool !== world.pool 自动重绑 scene;
   * 2) 分配器字地址在扩容前后保持稳定，已发布目录项无需重定位。
   */
  protected uploadWords(start: number, words: Uint32Array<ArrayBuffer>) {
    const end = (start + words.length) * 4;
    if (end > this.pool.size) {
      const old = this.pool;
      this.pool = this.device.createBuffer({
        size: Math.min(this.allocator.capacity * 4, 2 ** Math.ceil(Math.log2(end))),
        usage: old.usage,
      });
      const copy = this.device.createCommandEncoder();
      copy.copyBufferToBuffer(old, 0, this.pool, 0, old.size);
      this.device.queue.submit([copy.finish()]);
      this.textureBytes += this.pool.size - old.size;
      old.destroy();
    }
    this.device.queue.writeBuffer(this.pool, start * 4, words);
  }

  protected uploadSections(low: Extent, size: Extent, data: Uint32Array<ArrayBuffer>) {
    this.device.queue.writeTexture(
      { texture: this.info, mipLevel: 0, origin: low },
      data,
      { bytesPerRow: size[0] * 16, rowsPerImage: size[1] },
      size,
    );
  }

  protected uploadTreeLevel(level: number, low: Extent, size: Extent, data: Uint32Array<ArrayBuffer>) {
    this.device.queue.writeTexture(
      { texture: this.tree, mipLevel: level, origin: low },
      data,
      { bytesPerRow: size[0] * 4, rowsPerImage: size[1] },
      size,
    );
  }

  dispose() {
    this.info.destroy();
    this.tree.destroy();
    this.pool.destroy();
    this.regions.clear();
  }
}

export function objectTextures(device: GPUDevice) {
  const table = device.createTexture({ size: [1024, 48], format: "rgba32float", usage: usage() });
  const atlas = device.createTexture({
    size: [2048, 2048],
    format: "rgba8unorm",
    usage: usage() | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const store = new ObjectStore({
    image({ x, y, width, height, source }) {
      const dst = { texture: atlas, origin: { x, y } };
      if (source.kind === "image") {
        device.queue.copyExternalImageToTexture({ source: source.image }, dst, [width, height]);
      } else {
        device.queue.writeTexture(dst, source.data, { bytesPerRow: width * 4 }, [width, height]);
      }
    },
    rows(data, height) {
      device.queue.writeTexture({ texture: table }, data, { bytesPerRow: 1024 * 16 }, [1024, height]);
    },
    dispose() {
      table.destroy();
      atlas.destroy();
    },
  });
  return { store, table, atlas };
}

/**
 * [Contract] 1) 二进制文件布局以 assets-utils/MATERIAL_FORMAT.md 为 SSOT;
 * 2) 任一必要文件缺失立即抛错，异常时自动销毁已创建的全部 GPU 纹理防泄漏;
 * 3) views 顺序与 renderer bind() 绑定槽位 4..13、15 严格对应。
 */
export function materialTextures(
  device: GPUDevice,
  { files, info, catalog }: TextureSet,
  references: ArrayBuffer,
) {
  const made: GPUTexture[] = [];
  function texture(
    format: GPUTextureFormat,
    levels: { size: [number, number] | Extent; data: Uint8Array<ArrayBuffer> }[],
    array = false,
  ) {
    const tex = device.createTexture({
      size: levels[0].size,
      format,
      mipLevelCount: levels.length,
      usage: usage(),
    });
    made.push(tex);
    levels.forEach(({ size, data }, mipLevel) =>
      device.queue.writeTexture(
        { texture: tex, mipLevel },
        data,
        { bytesPerRow: size[0] * (format.startsWith("rgba32") ? 16 : 4), rowsPerImage: size[1] },
        size,
      ),
    );
    return tex.createView({ dimension: array ? "2d-array" : "2d" });
  }
  function table(buffer: ArrayBuffer, format: GPUTextureFormat) {
    const height = Math.max(1, Math.ceil(buffer.byteLength / (2048 * 16))),
      data = new Uint8Array(height * 2048 * 16);
    data.set(new Uint8Array(buffer));
    return texture(format, [{ size: [2048, height], data }]);
  }
  function atlas(name: string) {
    return texture("rgba8unorm", [
      { size: [info.atlasWidth, info.atlasHeight], data: new Uint8Array(requireFile(files, name)) },
    ]);
  }
  function tiles(name: string, format: GPUTextureFormat) {
    const src = new Uint8Array(requireFile(files, name)),
      levels: { size: Extent; data: Uint8Array<ArrayBuffer> }[] = [];
    const depth = Math.ceil(info.layers / 4);
    let offset = 0;
    for (let mip = 0; mip < info.levels; mip++) {
      const side = info.side >> mip,
        width = side * 2,
        data = new Uint8Array(width * width * depth * 4);
      for (let tile = 0; tile < info.layers; tile++) {
        const left = (tile & 1) * side,
          top = ((tile >> 1) & 1) * side;
        for (let row = 0; row < side; row++) {
          data.set(
            src.subarray(offset, offset + side * 4),
            4 * (left + width * (top + row + width * (tile >> 2))),
          );
          offset += side * 4;
        }
      }
      levels.push({ size: [width, width, depth], data });
    }
    return texture(format, levels, true);
  }

  try {
    const headersBuf = requireFile(files, "headers.bin");
    const fastBuf = requireFile(files, "fast.bin");
    const recordsBuf = requireFile(files, "quad-records.bin");
    const colors = voxelColors({
      info,
      catalog,
      fast: fastBuf,
      references,
      records: recordsBuf,
      surfaces: requireFile(files, "surface-layers.bin"),
      surfaceSpecular: requireFile(files, "surface-specular.bin"),
      atlas: requireFile(files, "atlas-color.bin"),
      atlasSpecular: requireFile(files, "atlas-specular.bin"),
    });
    const views = [
      table(headersBuf, "rgba32uint"),
      table(fastBuf, "rgba32float"),
      table(references, "rgba32uint"),
      table(recordsBuf, "rgba32float"),
      atlas("atlas-color.bin"),
      atlas("atlas-specular.bin"),
      tiles("surface-layers.bin", "rgba8unorm-srgb"),
      tiles("surface-specular.bin", "rgba8unorm"),
      atlas("atlas-normals.bin"),
      tiles("surface-normals.bin", "rgba8unorm"),
      table(colors.buffer as ArrayBuffer, "rgba32float"),
    ];
    return {
      views,
      bytes: made.reduce(
        (sum, t) =>
          sum +
          t.width *
            t.height *
            t.depthOrArrayLayers *
            (t.format.startsWith("rgba32") ? 16 : 4) *
            (t.mipLevelCount > 1 ? 4 / 3 : 1),
        0,
      ),
      dispose() {
        made.forEach((t) => t.destroy());
      },
    };
  } catch (e) {
    made.forEach((t) => t.destroy());
    throw e;
  }
}
