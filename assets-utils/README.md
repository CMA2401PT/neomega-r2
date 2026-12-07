# R2 材质与几何资源 (`neomega-view-utils/r2assets` & `neomega-r2-materials`)

`assets-utils` 统一承担 **Go 离线资源生成 / 归档读取** 与 **TS 浏览器端材质解压与热编译**。它把 Minecraft Java 客户端模型与纹理编译为同版本的几何表、实心面表、俯视色表、物品图集与浏览器材质包，使渲染器只需凭 32 位方块状态哈希查表绘制。

## 核心不变量

1. **严格单向依赖**：Go 运行时包（`r2assets`、`geometry`、`topcolor`、`item_render`）不依赖 `resourcegen/`；TS 包（`neomega-r2-materials`）仅在类型层引用 `neomega-r2-core`，浏览器运行时零第三方依赖。
2. **协议唯一事实源**：NVGT 几何表规范以 [geometry/FORMAT.md](geometry/FORMAT.md) 为准；R2 浏览器材质二进制布局以 [MATERIAL_FORMAT.md](MATERIAL_FORMAT.md) 为准。
3. **零重压 ZIP 读取**：Go `r2assets.OpenGzip` 直接给 ZIP 中的 `DEFLATE` 条目包 gzip 头尾（零重压、共享底层不可变切片）；非 `DEFLATE` 条目显式返回错误。
4. **图像采样一致性**：颜色通道采用线性预乘 sRGB 降采样，法线与高光通道采用线性独立平均；镂空裁切阈值统一为 `alpha < 26`；基岩高度图按相邻纹素高度差以 `1/16` 强度生成法线并按 `1/32` 格下沉。
5. **解码安全边界**：二进制解码器（`geometry.DecodeTables`、`topcolor.Decode`）必须校验文件头长度与索引范围，损坏输入一律返回 `error` 而非 panic/OOM。

## 自上而下正门地图

```text
Java 客户端 JAR + neomega-blocks 状态
  ──▶ resourcegen/generate.py (编排 8 个主题)
        ├──▶ geometry/ (NVGT v2 几何表) ──▶ solid-faces.nvsolid / top-colors.nvcolor / cube-materials.bin
        ├──▶ item_render/ & atlas/GenerateItemAtlas (展示框 3D 模型 & 2D 物品图标图集)
        └──▶ browser-materials ──▶ default-materials.zip & material-info.zip
                                        ├──▶ Go: r2assets.OpenArchive() / OpenGzip()
                                        └──▶ TS: neomega-r2-materials (openMaterialPack / compileMaterialPack / loadItemAtlasIndex)
```

| 子目录 / 入口 | 语言 | 职责 |
| --- | --- | --- |
| 根 Go 包（`catalog.go`, `files.go`） | Go | `r2assets.Archive`：从内存 ZIP 字节读取 `assets/` 文件与零重压 `OpenGzip` |
| [geometry/](geometry/README.md) | Go | NVGT v2 几何表定义、编解码与 [java_block_model](geometry/java_block_model/README.md) 烘焙 |
| `topcolor/`、[item_render/](item_render/README.md) | Go | 俯视代表色表（`NVTC`）与展示框静态物品模型查询 |
| [resourcegen/](resourcegen/README.md) | Go + Python | 按 `--java <版本>` 与 `--topic` 编排生成全部资源主题 |
| `src/index.ts`（`neomega-r2-materials`） | TypeScript | `openMaterialPack`、`compileMaterialPack`、`loadItemAtlasIndex`、`lookupItemIcon` |

## 核心数据结构与契约

```ts
// neomega-r2-materials 浏览器正门
export function openMaterialPack(bytes: Uint8Array): (name: string) => Promise<Response>;
export function compileMaterialPack(info: Uint8Array, input: MaterialInput, limit?: number): Promise<TextureSet>;
export function loadItemAtlasIndex(url: string): Promise<ItemAtlasIndex>;
export function lookupItemIcon(index: ItemAtlasIndex, itemId: string): ItemIconRect;
```

```go
// neomega-view-utils/r2assets Go 正门
func OpenArchive(data []byte) (*Archive, error)
func (a *Archive) Open(name string) (fs.File, error)
func (a *Archive) ReadDir(name string) ([]fs.DirEntry, error)
func (a *Archive) OpenGzip(name string) (io.Reader, int64, error)
```

## 最小可运行闭环

### 1. 生成整套 Java 渲染与修复资源

```sh
GOWORK=off python3 resourcegen/generate.py --java 26.3
# 仅生成俯视色表或修复器所需表：
GOWORK=off python3 resourcegen/generate.py --java 26.3 --topic java-blocks --topic solid-faces
```

### 2. 浏览器热编译用户材质包

```ts
import { compileMaterialPack } from "neomega-r2-materials"; // 独立发布包可改为 "./r2-materials.js"

const info = new Uint8Array(await (await fetch("./material-info.zip")).arrayBuffer());
const set = await compileMaterialPack(info, fileInput.files[0], 128);
await session.setTextures(set);
```

## 物品图标图集

从本地 Java 资源包目录、ZIP 或客户端 JAR 生成 2D 物品图标图集（`items-atlas.png` + `items-atlas.json`，左上角像素坐标、二次幂尺寸、确定性输出；动态/缺图物品共用紫黑棋盘格 `fallback`）：

```sh
GOWORK=off go run ./resourcegen/java-assets/cmd items-atlas \
  -pack /path/to/pack.zip -out generated/icons
```

浏览器按完整物品 ID 查询 Canvas 源矩形与归一化 UV（`u/v/su/sv`）：

```js
import { loadItemAtlasIndex, lookupItemIcon } from "./r2-materials.js";

const sheet = new Image();
sheet.src = "./icons/items-atlas.png";
const [index] = await Promise.all([loadItemAtlasIndex("./icons/items-atlas.json"), sheet.decode()]);
const { x, y, w, h } = lookupItemIcon(index, "minecraft:diamond_sword");
const ctx = document.querySelector("canvas").getContext("2d");
ctx.imageSmoothingEnabled = false;
ctx.drawImage(sheet, x, y, w, h, 0, 0, 32, 32);
```

Go 程序可直接调用 `neomega-view-utils/r2assets/resourcegen/java-assets/atlas` 的 `GenerateItemAtlas(ctx, os.DirFS(packDir))` 并调用 `icons.Write(outputDir)`。

## 深潜索引与验证

- R2 浏览器材质二进制协议（SSOT）：[MATERIAL_FORMAT.md](MATERIAL_FORMAT.md)
- NVGT v2 几何表二进制格式：[geometry/FORMAT.md](geometry/FORMAT.md)
- 8 主题生成编排与依赖：[resourcegen/README.md](resourcegen/README.md)
- 素材署名与许可：[resourcegen/java-assets/NOTICE.md](resourcegen/java-assets/NOTICE.md)
- 验证：`GOWORK=off go vet ./... && GOWORK=off go test -race ./... && npm -w assets-utils run check && npm -w assets-utils test`
