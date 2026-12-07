# neOmega R2 Frontend (`neomega-r2-frontend`)

`r2-frontend` 构建在 [r2-core](../r2-core/README.md) 与 [r2-mc](../r2-mc/README.md) 之上，提供两层严格分离的前端能力：
1. **合成与后处理层 (`neomega-r2-frontend/compositor`)**：在单 `<canvas>` 上消费 `r2-core` 的离屏 RGB/Depth 纹理，按需串联 **3×3 双边降噪 → WebSR 2× 超分 → 深度混合自定义图层 → 上屏 / PNG 导出**（零 UI 与 `r2-mc` 依赖）。
2. **共享查看器界面层 (`neomega-r2-frontend` & `neomega-r2-frontend/ui`)**：提供透视/正交导航、全屏地图与全景导出、参数组、设置抽屉、近景 SNBT 检查与材质热切换。

## 核心不变量

1. **包内单向依赖**：`compositor/` 与 `layers/` 只依赖 `neomega-r2-core`，严禁导入 `ui/`、`r2-mc` 或 `r2-materials`；`ui/` 仅通过 `src/compositor.ts` 正门消费合成与图层能力。
2. **GPU 销毁顺序**：`frame.color` / `frame.depth` 归 `r2-core` 所有；退出时宿主必须依次销毁自定义 `SceneLayer` → `compositor.dispose()`（或 `view.dispose()`）→ `renderer.dispose()`。
3. **图层重绘与深度按需契约**：`SceneLayer` 内容变化时递增 `revision`；每帧渲染世界前检查 `items.some(l => l.needsSceneDepth)`，按需向 `r2-core` 请求 `depthOutput: true`；深度缺失时仅绘制置顶标记。
4. **两种 `r2-frontend.js` 入口分工**：
   - `neomega-r2-frontend`（`dist/index.js` / `standalone` 装配出的 `r2-frontend.js`）：通过隔离 `iframe` 挂载 `mount()`。直接走 npm 包时需传入 `readResource` 与 `loadRecipe`；`standalone` 发布脚本会内嵌默认材质使两项可选。
   - `neomega-r2-frontend/ui`（`dist/web/r2-frontend.js`）：面向 Go/Web 内联宿主，导出 `mountLayout()`、`createView()`、`createViewerWorld()` 等，需配套引入样式表。
5. **全景导出独占锁**：全屏正交地图导出全景期间独占 `WorldSession`，取消或异常退出均自动恢复会话窗口。

## 自上而下正门地图

```text
neomega-r2-frontend (src/index.ts)          ──▶ mount() 独立 iframe 播放器 + Frontend / SceneOverlay + r2-mc 别名
neomega-r2-frontend/compositor (compositor.ts) ──▶ createCompositor / createBlockOutlineLayer / createMarkLayer / rgbaToPNG
neomega-r2-frontend/ui (src/ui.ts)          ──▶ mountLayout / createStartup / createView / createViewerWorld / frontendConfig
```

## 核心数据结构与契约

```ts
export interface SceneLayer {
  readonly revision: number;
  readonly needsSceneDepth: boolean;
  draw(pass: GPURenderPassEncoder, view: LayerView): void;
  dispose(): void;
}

export interface Scene {
  source: MinecraftSource;
  name?: string;
  camera?: CameraPosition;
  chunks?: () => ArrayBuffer | Promise<ArrayBuffer>;
  ocean?: number;
}

export interface Frontend {
  readonly overlay: SceneOverlay;
  setScene(scene: Scene): Promise<void>;
  moveCamera(camera: CameraPosition): void;
  pick(x: number, y: number): Promise<MinecraftHit | null>;
  setMaterialPack(input: MaterialInput, limit?: number): Promise<void>;
  dispose(): void;
}
```

## 最小可运行闭环

### 方式一：单页 HTML 使用 `mount()`（standalone 发行入口）

```html
<!doctype html>
<meta charset="utf-8">
<style>body { margin: 0 } #world { height: 100dvh }</style>
<div id="world"></div>
<button id="home">返回起点</button>
<script type="module">
  import { mount, MemoryWorld, memorySource } from "./r2-frontend.js";

  const world = new MemoryWorld();
  world.fill([0, 0, 0], [31, 0, 31], 'minecraft:grass_block ["snowy"="false"]');
  const camera = { position: [16, 8, 32], yaw: 0, pitch: -0.45 };
  const home = document.querySelector("#home");
  const view = await mount(document.querySelector("#world"), {
    source: memorySource(world),
    camera,
    actions: home,
    chunks: () => world.chunkIndex(),
    helpHTML: "<h3>场景操作</h3><p>点击返回起点可重置相机。</p>",
  });
  home.onclick = () => view.moveCamera(camera);
</script>
```

> 通过 npm 包 `import { mount } from "neomega-r2-frontend"` 直接调用时，须额外传入 `readResource: openMaterialPack(...)` 与 `loadRecipe(signal)`。

### 方式二：仅使用合成管线与深度混合图层（`compositor`）

```ts
import { createRenderer } from "neomega-r2-core";
import { createBlockOutlineLayer, createCompositor } from "neomega-r2-frontend/compositor";

const canvas = document.querySelector("canvas")!;
const renderer = await createRenderer({ assets: "/r2/assets/" });
const compositor = createCompositor(renderer.device, canvas);
const outlines = createBlockOutlineLayer(renderer.device, compositor.format);
outlines.blockOutline([0, 0, -4], { stroke: "#ffffff", strokeWidth: 2 });

const camera = { position: [0.5, 2, 1] as const, yaw: 0, pitch: -0.3 };
const items = [outlines];
await renderer.render(camera, {
  width: 640, height: 360, ocean: 0, synchronize: true,
  depthOutput: items.some((l) => l.needsSceneDepth),
});
if (renderer.frame) {
  compositor.present(renderer.frame, {
    displaySize: { width: 1280, height: 720 },
    layers: { items, camera, aspect: 640 / 360, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight },
  });
}
```

### 方式三：宿主内联挂载标准 UI（`ui`）

1. 引入 `dist/web/style.css`（由 `assemble.mjs web` 复制为 `style.css`），按需在 HTML 放置 `<template id="leading-actions|actions|settings-extra|help-extra">`。
2. 调用 `mountLayout()`、`createStartup()`、`createRenderer(...)`、`createViewerWorld(...)` 与 `createView(...)` 驱动帧循环（参考 [demo/main.ts](demo/main.ts)）。

## 本地演示、功能说明与深潜索引

- **启动本地演示**（仓库根目录）：
  ```sh
  npm ci
  GOWORK=off python3 assets-utils/resourcegen/generate.py --java 26.3 --topic browser-materials
  npm run demo
  ```
  访问 `http://127.0.0.1:2415/`（支持 `?scene=special`、`?scene=frames`、`?scene=frame_items` 及 `/release/standalone.html`、`/release/datasource.html`、`/release/color-depth.html`）。
- **地图与全景导出**：主视图默认透视、全屏地图默认正交（右上角均可切换投影）。正交地图点击底栏“导出全景”填写对角方块坐标（两端包含、自动外扩至整区块），按当前渲染档、超采样、降噪与超分设置流式导出 PNG。
- **近景 SNBT 检查**：点亮底栏手套后，带 SNBT 的近景方块显示红色线框，点击方块或展示框可查看原文；区域卸载时自动清理记录。
- **浏览器装配与发布**：[scripts/release-browser/README.md](../scripts/release-browser/README.md)
- **构建与验证**：`npm -w r2-frontend run build && npm -w r2-frontend run check && npm -w r2-frontend test`
