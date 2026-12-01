# neOmega R2 Frontend (`neomega-r2-frontend`)

`r2-frontend` 构建在 [r2-core](../r2-core/README.md) 之上，提供两层递进的高层能力：

1. **合成与后处理管线 (`neomega-r2-frontend/compositor`)**：在**单张 `<canvas>`** 上接收 `r2-core` 输出的 RGB 与深度纹理，按需串联 **3×3 双边降噪** → **WebSR 2× 超分** → **按宿主指定的顺序绘制图层** → **上屏 / PNG 编码导出**。
2. **共享查看界面 (`neomega-r2-frontend` / `neomega-r2-frontend/ui`)**：包含相机飞行控制、可切换投影的全屏地图与区块占用概览、坐标跳转、参数组管理、设置抽屉、渲染信息与材质包切换。支持两种集成方式：
   - **开箱即用 `mount()`**：发布脚本为单文件 `r2-frontend.js` 注入选定的材质，通过隔离 `iframe` 直接挂载完整播放器（适合单页 HTML）。
   - **宿主内联挂载 `mountLayout()` + `createView()`**：在宿主页面内挂载标准布局与插槽（Viewer、离线播放器、Demo 共用）。

## 运行本地演示

首次运行时，在 neomega-r2 根目录安装依赖并生成浏览器材质。

```sh
npm ci
python3 assets-utils/resourcegen/generate.py --java 26.3 --topic browser-materials
npm run demo
```

之后运行 `npm run demo` 即可。启动命令从当前源码构建页面，并读取本地生成的材质。

打开 <http://127.0.0.1:2415/>，拖动视角，用 WASD 移动、空格上升、Shift 下降；底栏可切换内置测试场景。打开 <http://127.0.0.1:2415/?scene=special> 可直接查看陶罐、旗帜和告示牌。打开 <http://127.0.0.1:2415/?scene=frames> 可以围绕同一个支撑方块观察六个朝向的空展示框，点亮底栏的手套，再单击框体查看实体 SNBT。带物品的场景并排放置了海晶灯、钻石剑和橡木楼梯。[打开物品展示框](http://127.0.0.1:2415/?scene=frame_items)。其他示例页：

- 内存世界单页接入：<http://127.0.0.1:2415/release/standalone.html>（源码 [standalone.html](../examples/standalone.html)）
- 按需 `DataSource` 接入：<http://127.0.0.1:2415/release/datasource.html>（源码 [datasource.html](../examples/datasource.html)）
- 离屏核心 RGB + 深度 + 拾取：<http://127.0.0.1:2415/release/color-depth.html>（源码 [颜色与深度示例](../examples/color-depth.html)）

## 方式一：单页 HTML 直接使用 `mount()`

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

- `view.setScene({ source, camera, name, chunks, ocean })` 可切换数据源，`view.setMaterialPack(file)` / `setMaterialPack(null)` 切换材质，`view.dispose()` 销毁并归还宿主 DOM 按钮。
- `view.overlay` 管理与场景深度交互的标记（`marker`、`polygon`、`line`、`blockOutline`、`blockFace`），默认与核心输出的深度图比较遮挡，设置 `alwaysVisible: true` 时置顶绘制。

## 方式二：只使用合成与后处理管线 (`compositor`)

合成器接收核心的离屏画面，完成降噪和超分，然后按 `present()` 的图层列表顺序叠加到画布上。宿主可以直接使用方块线框图层。同一批线框在相机移动时共用已上传的坐标。文字或其他自定义图层也可以通过同一个入口接入。

图层实现 `SceneLayer` 接口。内容改变时递增 `revision`，让合成器在世界静止时也能重画。宿主在绘制世界前查询各层的 `needsSceneDepth`，有遮挡需求时向核心请求深度。`draw(pass, view)` 在已有的 WebGPU 渲染通道内绘制，图层绑定自己的管线和资源。视图提供相机、投影宽高比、CSS 尺寸、输出像素尺寸和只读深度。深度暂缺时仍可绘制置顶标记。

下面用一个单位线框标出海面上的一格，适用于装有 R2 浏览器材质的页面。线宽以 CSS 像素计，即使射线采样分辨率低于画布分辨率，也能保持粗细。

```ts
import { createRenderer } from "neomega-r2-core";
import { createBlockOutlineLayer, createCompositor } from "neomega-r2-frontend/compositor";

const canvas = document.querySelector("canvas")!;
const renderer = await createRenderer({ assets: "/r2/assets/" });
const compositor = createCompositor(renderer.device, canvas);
const outlines = createBlockOutlineLayer(renderer.device, compositor.format);
outlines.blockOutline([0, 0, -4], { stroke: "#ffffff", strokeWidth: 2 });

const camera = { position: [0.5, 2, 1], yaw: 0, pitch: -0.3 };
const width = 640, height = 360;
const items = [outlines];
await renderer.render(camera, {
  width, height, ocean: 0, synchronize: true,
  depthOutput: items.some(layer => layer.needsSceneDepth),
});
if (renderer.frame) {
  compositor.present(renderer.frame, {
    displaySize: { width: 1280, height: 720 },
    layers: { items, camera, aspect: width / height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight },
  });
}
```

宿主管理图层的生命周期，退出时依次调用 `outlines.dispose()`、`compositor.dispose()` 和 `renderer.dispose()`。如果需要导出世界画面，`compositor.renderToPNG(frame, options)` 直接使用离屏帧和后处理参数。

## 方式三：宿主内联挂载 UI (`ui`)

适合桌面查看器或离线播放器等需要在同一文档内注入按钮、对话框和自定义数据源逻辑的宿主：

1. 引入 `/r2/style.css`，在页面放置可选 `<template id="leading-actions|actions|settings-extra|help-extra">`。
2. 调用 `mountLayout()` 挂载布局与插槽，调用 `createStartup()` 创建启动提示。
3. 使用 `createRenderer(...)` 与 `createView({ renderer, camera, settings, startup, scene, ... })` 驱动帧循环。

参考实现见 [demo/main.ts](demo/main.ts) 与 [apps/neomega-viewer-r2/web/app.ts](../../apps/neomega-viewer-r2/web/app.ts)。

## 从全屏地图导出全景

主视图默认透视，小地图每次打开时默认正交。两种视图都可用右上角投影按钮切换。正交时拖动平移、围绕指针缩放和旋转；透视时使用飞行操作，触屏显示方向键。小地图仅在正交模式下启用全景导出。

点击地图底部 HUD 最右侧的“导出全景”，填写两个对角的 X、Z **方块坐标**，两端都包含在内。默认范围取当前视口四角在地图中心高度上的外接方块矩形。导出时向外补齐到完整区块。例如，从（0, 0）到（512, 512）会覆盖（0, 0）到（527, 527）。对话框会显示补齐后的方块范围和 PNG 尺寸。旋转地图时，导出的矩形画布也可能包含选区四角以外的周边地形。每格像素数默认沿用地图的渲染比例，可以在导出前修改。

导出固定地图朝向、俯角、时刻、材质与布光，在区块占用概览里也会加载真实地形。各瓦片沿用当前渲染档和导出超采样；开启静止累积时，每块使用相同的样本数，并沿用降噪和超分设置。导出过程中可取消，结束后回到原来的地图位置。地形和投影物的可见距离仍受 R2 的区域窗口限制。

## 点击查看近景 SNBT

点击底栏手套开启检查。带 SNBT 的近景方块会显示红色线框，点击方块或展示框可查看原文。再点一次手套会移除线框并停止点击检查。

使用 `mount()` 时，查看器会记录当前近景的原始快照。自行组装标准界面时，调用 `createViewerWorld(renderer, source)` 创建可查看原文的世界，将返回的世界交给 `view.frame(now, world)`。查看器在点击时按所属格坐标查方块，按实例 ID 查实体，然后在 HTML 面板显示原文。近景区域卸载时也释放对应记录。

近景数据如何提交，以及陶罐、旗帜、告示牌和展示框如何呈现，见 [Minecraft 世界接口](../r2-mc/README.md)。

## 宿主选择材质

通过 npm 包直接调用 `mount` 时，传入 `readResource(name)` 和 `loadRecipe(signal)`。前者供渲染器按文件名读取纹理与模型，后者只在用户切换材质时读取配套的合成配方。WebSR 模型参数随前端编译。

```ts
import { mount } from "neomega-r2-frontend";
import { openMaterialPack } from "neomega-r2-materials";

const pack = await fetch("./default-materials.zip");
if (!pack.ok) throw Error("默认材质加载失败");
await mount(container, {
  source,
  readResource: openMaterialPack(new Uint8Array(await pack.arrayBuffer())),
  async loadRecipe(signal) {
    const response = await fetch("./material-info.zip", { signal });
    if (!response.ok) throw Error("材质配方加载失败");
    return new Uint8Array(await response.arrayBuffer());
  },
});
```

包内构建输出可注入资源的 `dist/index.js`，并把内联 UI 的脚本和样式写入 `dist/web/`。Go 应用通过[发布脚本](../scripts/release-browser/README.md)组合各包的网页产物，然后用自己的 `go:embed` 提供静态文件。
