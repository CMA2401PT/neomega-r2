# neOmega R2

`neomega-r2` 是基于浏览器 WebGPU 的 Minecraft 方块世界射线渲染引擎与材质/修复工具库。本仓库只提供纯渲染核心、Minecraft 外观适配、材质生成编译工具、共享合成/UI 前端及 Java 方块邻接修复库；终端启动器、存档选择器和离线导出服务由独立的宿主应用（如 `neomega-viewer-r2`）按需装配。

## 核心不变量

1. **严格单向分层**：`r2-core` 零运行时第三方依赖；`r2-mc` 依赖 `r2-core`；`r2-frontend/compositor` 仅依赖 `r2-core`；`r2-frontend/ui` 汇总 `compositor`、`r2-mc` 与 `r2-materials`；`fix-utils` 独立于渲染器运行。
2. **宿主交付数据**：渲染器不读写存档或网络协议，宿主通过统一的 `DataSource` / `WorldSink` 协议交付区域方块与近景对象。
3. **版本对齐**：方块状态哈希、材质包（`default-materials.zip` / `material-info.zip`）与实心面表（`solid-faces.nvsolid`）必须来自同一 Java 目标版本构建。
4. **热路径零额外拷贝**：离屏渲染直接输出 GPU 纹理句柄（左上角原点 RGB + `r32float` Depth），由合成器在同一 `GPUDevice` 上零拷贝衔接后处理与叠加图层。

## 自上而下正门地图

```text
DataSource (MemoryWorld / 宿主数据源)
  └─▶ r2-mc（解析 Java 方块实体 / 实体 SNBT 与物品展示框）
        └─▶ WorldSession ──▶ r2-core（离屏 WebGPU：RGB 纹理 + Depth 纹理 + pick + createCapture）
                                └─▶ r2-frontend/compositor（降噪 → WebSR 2× 超分 → 深度混合图层 → 画布 / PNG）
                                      └─▶ r2-frontend/ui（共享 HUD / 地图 / 设置）与 mount() 独立播放器
```

| 模块 | 职责 | 包 / Go 模块名 | 对外入口 / 产物 |
| --- | --- | --- | --- |
| [r2-core](r2-core/README.md) | 纯离屏 WebGPU 射线渲染核心、`WorldSession`、`DataSource`、`MemoryWorld`、`ObjectRegistry` 与 `extra-utils/large-view` | `neomega-r2-core` | `r2-core.js` |
| [r2-mc](r2-mc/README.md) | Java 特殊方块（旗帜/陶罐/告示牌/附魔书）、实体与物品展示框外观及实例拾取 | `neomega-r2-mc` | `r2-mc.js` |
| [assets-utils](assets-utils/README.md) | Go 资源生成管线与零重压 ZIP 读取；TS 浏览器材质解压、热编译与 2D 物品图标索引 | `neomega-view-utils/r2assets` / `neomega-r2-materials` | `r2-materials.js`、`default-materials.zip`、`material-info.zip` |
| [r2-frontend](r2-frontend/README.md) | 单画布后处理合成管线（`compositor`）、共享内联界面（`ui`）及独立 iframe 播放器（`mount`） | `neomega-r2-frontend` | `dist/web/r2-frontend.js`（模块化 UI） / standalone `r2-frontend.js`（内嵌材质 `mount`） |
| [fix-utils](fix-utils/README.md) | 按周围方块与六面实心表补全/重算 Java 方块邻接属性 | `neomega-view-utils/fixer` | `java-postprocess`、`solidtable` |
| [scripts/release-browser](scripts/release-browser/README.md) | 装配 `web`（供 Go 宿主嵌入）与 `standalone`（独立播放器 + COS 发布）发行目录 | — | `assemble.mjs`、`serve.mjs`、`publish-cos.py` |

> 两种浏览器入口区别：`web` 装配产出的 `r2-frontend.js` 面向内联 UI 宿主（导出 `mountLayout` / `createView`）；`standalone` 装配产出的 `r2-frontend.js` 内嵌默认材质与配方，面向单页 HTML（导出 `mount`）。

## 最小可运行闭环

### 在单页 HTML 中加载（开箱即用）

在支持 WebGPU 的浏览器通过 HTTPS 或 localhost 打开以下 HTML，即可加载内嵌默认材质的完整查看器：

```html
<!doctype html>
<meta charset="utf-8">
<title>R2 草地示例</title>
<style>body { margin: 0 } #world { height: 100dvh }</style>
<div id="world"></div>
<script type="module">
  import { MemoryWorld, memorySource, mount } from "https://omega-1259160345.cos.accelerate.myqcloud.com/r2/r2-frontend.js";

  const world = new MemoryWorld();
  world.fill([0, 0, 0], [31, 0, 31], 'minecraft:grass_block ["snowy"="false"]');
  await mount(document.querySelector("#world"), {
    source: memorySource(world),
    camera: { position: [16, 8, 32], yaw: 0, pitch: -0.45 },
  });
</script>
```

### 按层选择的六个单文件示例

每个示例均可单独保存并在 WebGPU 浏览器直接打开（或运行 `npm run demo` 后访问 `http://127.0.0.1:2415/release/<文件名>`）：

| 接入层 | 基础能力示例 | 自定义 `DataSource` 示例 |
| --- | --- | --- |
| `r2-core` | [color-depth.html](examples/color-depth.html)（离屏 RGB + 深度 + 拾取） | [core-datasource.html](examples/core-datasource.html)（`sink.region` + `sink.objects`） |
| `r2-mc` | [mc-item-frame.html](examples/mc-item-frame.html)（展示框与实体 ID 拾取） | [mc-datasource.html](examples/mc-datasource.html)（`sink.near` 近景快照） |
| `r2-frontend` | [standalone.html](examples/standalone.html)（标准查看器 `mount`） | [datasource.html](examples/datasource.html)（查看器按需生成区块） |

自建画布时，按需组合 COS 发行文件：
- 仅离屏渲染：[r2-core.js](https://omega-1259160345.cos.accelerate.myqcloud.com/r2/r2-core.js) · [r2-materials.js](https://omega-1259160345.cos.accelerate.myqcloud.com/r2/r2-materials.js) · [default-materials.zip](https://omega-1259160345.cos.accelerate.myqcloud.com/r2/default-materials.zip)（运行时换材质另需 [material-info.zip](https://omega-1259160345.cos.accelerate.myqcloud.com/r2/material-info.zip)）
- 含 Minecraft 外观与实体拾取：额外加载 [r2-mc.js](https://omega-1259160345.cos.accelerate.myqcloud.com/r2/r2-mc.js)（与 `r2-core.js` 同目录部署）

## 构建、测试与深潜索引

环境依赖：**Node.js 24+**、**Go 1.25.5+**、**Python 3.10+**（生成资源与 COS 发布另需 **uv**；Go 本地 `replace` 指向同级 `neomega-blocks` 和 `neomega-nbt`）：

```sh
npm ci
npm run build
npm run check
npm test
(cd assets-utils && GOWORK=off go vet ./... && GOWORK=off go test -race ./...)
(cd fix-utils && GOWORK=off go vet ./... && GOWORK=off go test -race ./...)
```

完整资源生成与全量验收（含生成表测试）：

```sh
GOWORK=off python3 assets-utils/resourcegen/generate.py --java 26.3
export R2_GENERATED="$PWD/assets-utils/generated/26.3"
export NEOMEGA_BLOCK_TABLES="$R2_GENERATED/java-blocks"
npm test
(cd assets-utils && GOWORK=off go test ./...)
(cd fix-utils && GOWORK=off go test ./...)
```

深潜文档索引：
- Agent 维护指南与门禁路由：[AGENTS.md](AGENTS.md)
- R2 浏览器材质二进制协议：[assets-utils/MATERIAL_FORMAT.md](assets-utils/MATERIAL_FORMAT.md)
- 浏览器装配与 COS 发布：[scripts/release-browser/README.md](scripts/release-browser/README.md)
- 物品图标图集生成与 Canvas 绘制：[assets-utils/README.md#物品图标图集](assets-utils/README.md#物品图标图集)
