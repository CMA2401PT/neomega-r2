# neOmega R2 Core (`neomega-r2-core`)

`r2-core` 是 R2 的**纯离屏 WebGPU 射线渲染核心**与**世界会话层**，**零运行时第三方依赖**。它封装循环体素目录、层次空域跳跃、跨格片段、光线反弹与动态对象求交，向宿主只暴露离屏纹理输出（RGB + Depth）、像素拾取、离屏多采样抓取和按需加载会话。

材质包解压编译见 [assets-utils](../assets-utils/README.md)，合成后处理与 UI 见 [r2-frontend](../r2-frontend/README.md)，浏览器材质二进制布局见 [MATERIAL_FORMAT.md](../assets-utils/MATERIAL_FORMAT.md)。

## 核心不变量

1. **坐标与深度约定**：所有输出（`frame.color`、`frame.depth`、`pixels()`、`depthPixels()`、`pick()`）统一**左上角原点**（行 0 在顶部）。`frame.depth` 为 `r32float` 沿相机 `forward` 方向到首个可见表面的距离（单位：方块），天空为 `-1`；完全透明孔洞继续向后求交。
2. **世界空间尺度**：区域（`r2region`）宽 128 格（8×8 区块），子区块（section）为 16×16×16（XZY 排列），垂直范围固定为 `Y ∈ [-64, 448)`（32 个 section，高度 512）。`farRadius` 向上取 8 区块整数倍；近景纵向半径钳制为 `min(nearRadius + 1, 12)`。
3. **所有权与生命周期**：
   - `renderer.frame.color` / `frame.depth` 归 `Renderer` 所有，下一次 `render()` 或 `dispose()` 会覆盖/销毁；
   - `sink.region(x, z, data)` 会把 `data` 的 `ArrayBuffer` 转移给 Worker（调用方不可再读写）；
   - `renderer.createWorld()` 会销毁并重建旧世界目录与 `ObjectStore`；退出时须先 `session.dispose()` 再 `renderer.dispose()`。
4. **并发与错误契约**：交互渲染同时仅允许 1 帧在途（`pendingFrame` 时 `render()` 返回 `false`）；调用未编译的 `tier` 必须显式报错而非静默跳过；`exportPanorama` 调用期间独占 `WorldSession`；`WorldSession` 关闭后拒绝 `waitUntilReady` / `setTextures`。
5. **着色器性能底线**：`shaders/ray.glsl` 中 `march()` 与 `sunVisibility()` 保持全 WGSL 单调用点（由 `tests/webgpu-compile.test.mjs` 守门）；`locate()` 保持单出口 `return` 避免 D3D 校验错误。

## 自上而下正门地图

```text
DataSource (MemoryWorld / 宿主)
  ──▶ WorldSession.focus() / publish() / waitUntilReady()
        ├──▶ Scene Worker (prepareRegion: 解码 TLP4 → 跨格片段 → 层次目录词)
        └──▶ ObjectStore (ObjectRegistry 静态网格 / 动画盒体 + 2048×2048 贴图图集)
              ──▶ RegionDirectory & GPUWorld (循环目录 + 动态池分配)
                    ──▶ Renderer (render / pick / createCapture / setTextures)
                          ──▶ FrameOutput { color, depth, width, height, revision }
```

| 正门导出 | 角色 |
| --- | --- |
| `createRenderer`, `loadTextureSet` | 创建离屏渲染器、加载/切换材质集合与按需编译渲染档位（`"voxel" \| "basic" \| "shading" \| "accumulation"`） |
| `WorldSession`, `terrainCacheDefaultsMiB` | 按相机焦点订阅 `DataSource` 区域与近景对象、驱动 Worker 准备并增量发布至 GPU |
| `MemoryWorld`, `memorySource`, `encodeRegion`, `decodeRegion`, `hashSections`, `blockHash`, `AIR` | 内存方块/对象世界、区域 `TLP4` 编解码与 FNV-1a 状态哈希 |
| `ObjectRegistry` | 注册静态三角网格或动画盒体工厂，供近景对象与 `r2-mc` 特殊方块/实体复用 |
| `cameraBasis`, `cameraRay`, `cameraSpan`, `inNearRange` | 透视/正交相机基向量、拾取射线与统一近景范围判定 |
| `neomega-r2-core/extra-utils/large-view` (`exportPanorama`, `panoramaLayout`) | 独立子入口：独占会话分块正交渲染并流式写出大图 PNG |

## 核心数据结构与契约

```ts
export interface Camera {
  position: Vec3;
  yaw: number;
  pitch: number;
  fov?: number;         // 透视垂直视场角（弧度）
  orthographic?: number; // 正交高度跨度（格）；设置后启用正交投影
}

export interface FrameOutput {
  color: GPUTexture;        // rgba8unorm，左上角原点
  depth: GPUTexture | null; // r32float，天空为 -1
  width: number;
  height: number;
  revision: number;
}

export interface PickResult {
  position: [number, number, number]; // 命中格（命中对象时为对象原点格）
  normal: [number, number, number];   // 表面外法线
  objectKey?: string;                 // 启用 objects: true 且命中对象时返回
}

export interface DataSource {
  open(sink: WorldSink): void;
  want(change: WantChange): void;
  close(): void;
}
```

### 区域编码（`TLP4`）

`sink.region(x, z, data)` 与 `encodeRegion` / `decodeRegion` / `hashSections` 共享同一小端 `u32` 二进制格式：

| 偏移 | 类型 | 含义 |
| --- | --- | --- |
| `0` | `u32` | 魔数 `0x34504c54`（ASCII `"TLP4"`） |
| `1` | `u32` | 非空子区块数 `count`（纯空气子区块省略） |
| 重复 `count` 次 | 变长 `u32[]` | 每个子区块依次为：`cx (i32 0..7)`、`sy (i32 -4..27)`、`cz (i32 0..7)`、`paletteLength (u32)`、`palette[paletteLength]`（各为 `blockHash` `u32`）、`wordCount (u32)`、`packedWords[wordCount]`（按 `bits = max(1, ceil(log2(paletteLength)))` 紧凑打包 4096 格，格序 `XZY`：`((x * 16 + z) * 16 + y)`） |

## 最小可运行闭环

### 1. 离屏渲染、读回深度与拾取

```ts
import { createRenderer } from "neomega-r2-core"; // 独立发布包可改为 "./r2-core.js"
import { openMaterialPack } from "neomega-r2-materials";

const pack = await fetch("./default-materials.zip");
const renderer = await createRenderer({
  readResource: openMaterialPack(new Uint8Array(await pack.arrayBuffer())),
  depthOutput: true,
});

const camera = { position: [0, 8, 0] as const, yaw: 0, pitch: -0.2 };
await renderer.render(camera, { width: 640, height: 360, ocean: 0, synchronize: true });
const [rgba, depthValues] = await Promise.all([renderer.pixels(), renderer.depthPixels()]);
const hit = await renderer.pick(camera, { width: 640, height: 360, x: 320, y: 180 });
```

### 2. 世界会话与自定义近景对象

```ts
import { createRenderer, MemoryWorld, memorySource, ObjectRegistry, WorldSession } from "neomega-r2-core";

const renderer = await createRenderer({ assets: "./assets/" });
const registry = new ObjectRegistry();
registry.register("slope", () => ({
  texture: { width: 1, height: 1, pixels: Uint8Array.of(255, 160, 40, 255) },
  mesh: {
    vertices: [
      { position: [0, 0, 0], uv: [0, 0] },
      { position: [2.5, 0, 0], uv: [1, 0] },
      { position: [0, 1.5, 1], uv: [0, 1] },
    ],
    triangles: [{ indices: [0, 1, 2] }],
  },
}));

const world = new MemoryWorld();
world.fill([0, 0, 0], [15, 0, 15], "minecraft:stone");
world.addObject({ key: "slope-1", kind: "slope", position: [4.5, 1, 4] });
world.commit();

const session = new WorldSession(renderer, memorySource(world), { registry });
session.focus([8, 6, 20], { nearRadius: 4, farRadius: 8 });
await session.waitUntilReady();
await renderer.render({ position: [8, 6, 20], yaw: 0, pitch: -0.4 }, { width: 640, height: 360, synchronize: true });
```

> 离线/批处理推荐在 `focus()` 后调用 `await session.waitUntilReady({ objects, signal })`；交互帧循环每帧调用 `session.focus(...)` → `session.publish()` → `renderer.render(...)`。运行中切换渲染档前调用 `await renderer.compile(tier)`，热替换材质包调用 `await session.setTextures(set)`。

### 深潜索引与构建测试

- 单文件可运行示例：[examples/color-depth.html](../examples/color-depth.html)、[examples/core-datasource.html](../examples/core-datasource.html)
- 大图正交导出：[extra-utils/large-view/index.ts](extra-utils/large-view/index.ts)
- 构建与验证：`npm -w r2-core run build && npm -w r2-core run check && npm -w r2-core test`
