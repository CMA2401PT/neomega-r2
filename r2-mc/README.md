# neOmega R2 Minecraft 外观适配 (`neomega-r2-mc`)

`r2-mc` 位于 [r2-core](../r2-core/README.md) 之上，负责把 Java 方块状态与近景方块实体/普通实体 SNBT 转换为 `r2-core` 可渲染的静态网格、动画盒体与贴图，并对外提供带实例 ID 的拾取接口。它复用宿主创建的 `Renderer`，不管理画布或 UI。

## 核心不变量

1. **快照整体替换**：对同一 `(x, z)` 区域调用 `sink.near(x, z, snapshot)` 会整体替换该区域先前的 `blockEntities` 与 `entities` 记录；空数组撤下该类全部对象。
2. **身份与键前缀分域**：方块实体以整数格坐标标识；普通实体由数据源分配世界内稳定的 `entityId`。内部通过 `"block/"`、`"entity/"`、`"custom/"` 三个互斥前缀隔离对象键，防止宿主自定义对象与内置特殊方块/实体碰撞。
3. **故障隔离与安全解析**：单条 SNBT 语法错误或超深嵌套一律抛出 `SyntaxError` 并转交 `onError`，不中断其余方块/实体渲染；资源异步缓存检查 `response.ok` 且失败时自动驱逐缓存，不永久毒化。
4. **缓冲转移保护**：`sink.region(x, z, data)` 会把 `ArrayBuffer` 转移到 `r2-core` Worker；`r2-mc` 必须在转移前对需用于特殊方块状态检查的子区块完成 `.slice()` 复制。
5. **释放顺序**：宿主退出时停止帧循环，先调用 `session.dispose()`，再调用 `renderer.dispose()`。

## 自上而下正门地图

```text
MinecraftSource (MinecraftMemoryWorld / 宿主数据源)
  ──▶ createMinecraftWorld(renderer, source, options)
        ├──▶ special-blocks/（陶罐纹样、旗帜多层合成、告示牌字模排版、附魔台翻书）
        ├──▶ entities/item-frame/（六朝向展示框 + 8 档旋转 + 静态物品/图标网格）
        └──▶ WorldSession (r2-core) ──▶ pick() 映射 "entity/<id>" 为 MinecraftHit.entityId
```

| 正门导出 | 角色 |
| --- | --- |
| `createMinecraftWorld(renderer, source, options)` | 装配含 Minecraft 特殊方块与实体的 `{ session, pick }` |
| `defaultMinecraftAssets` | 随包分发的默认贴图、字模与静态物品形状 URL 集合 |
| `MinecraftMemoryWorld`, `minecraftMemorySource` | 支持 `setBlockEntity` / `setEntities` / `commit` 的内存世界与数据源 |

## 核心数据结构与契约

```ts
export interface NearSnapshot {
  blockEntities: [[number, number, number], string][]; // [整数坐标, SNBT]
  entities: [string, string][];                        // [稳定 entityId, SNBT]
}

export interface MinecraftSink extends Omit<WorldSink, "objects"> {
  near(x: number, z: number, snapshot: NearSnapshot): void;
  objects?(x: number, z: number, descriptors: ObjectDescriptor[]): void;
}

export interface MinecraftSource {
  open(sink: MinecraftSink): void;
  want(change: WantChange): void;
  close(): void;
}

export interface MinecraftHit {
  position: [number, number, number];
  normal: [number, number, number];
  entityId?: string; // 命中普通实体（如物品展示框或框内物品）时返回
}
```

## 最小可运行闭环

```ts
import { createRenderer } from "neomega-r2-core"; // 独立发布包可改为 "./r2-core.js"
import {
  createMinecraftWorld,
  defaultMinecraftAssets,
  MinecraftMemoryWorld,
  minecraftMemorySource,
} from "neomega-r2-mc"; // 独立发布包可改为 "./r2-mc.js"

const renderer = await createRenderer({ assets: "./assets/" });
const data = new MinecraftMemoryWorld();
data.set(0, 0, 0, "minecraft:stone");
data.setEntities([0, 0, 0], [
  ["frame-1", '{id:"minecraft:item_frame",Pos:[0.5d,1.5d,0.5d],Facing:3b,Item:{id:"minecraft:diamond_sword"}}'],
]);
data.commit();

const { session, pick } = createMinecraftWorld(renderer, minecraftMemorySource(data), {
  assets: defaultMinecraftAssets,
});

const camera = { position: [0.5, 1.5, 4] as const, yaw: 0, pitch: 0 };
session.focus(camera.position, { nearRadius: 2, farRadius: 8 });
await session.waitUntilReady();
await renderer.render(camera, { width: 320, height: 240, ocean: 0, synchronize: true });
const hit = await pick(camera, { x: 160, y: 120, width: 320, height: 240 }); // hit?.entityId === "frame-1"
```

## 外观机制、素材声明与深潜索引

- **特殊方块**：陶罐纹样、旗帜多层图案与告示牌文字在主线程合成贴图并拆为静态三角形提交给 `r2-core`，同外观共享图集空间并在离开近景时自动回收；附魔台书本仅在近景以动画盒体出现。字模取自 Java 默认位图字体与 GNU Unifont 16.0.01，详见 [src/special-blocks/NOTICE.md](src/special-blocks/NOTICE.md)。
- **物品展示框**：框体纹理取自 Java 26.3 客户端（[src/entities/item-frame/](src/entities/item-frame/)）；框内物品按 `Item.id` 或 `minecraft:item_model` 查静态物品表（[src/items/](src/items/)，许可声明见 [THIRD_PARTY_NOTICES.txt](src/items/THIRD_PARTY_NOTICES.txt)），按 `ItemRotation` 每次旋转 45°，框体与物品共享 `entityId`。
- **单文件示例**：[examples/mc-item-frame.html](../examples/mc-item-frame.html)、[examples/mc-datasource.html](../examples/mc-datasource.html)
- **构建与验证**：`npm -w r2-mc run build && npm -w r2-mc run check && npm -w r2-mc test`
