# R2 材质资源 (`neomega-view-utils/r2assets` & `neomega-r2-materials`)

方块数据只携带状态哈希。渲染器需要同版本的状态映射、模型和贴图，才能把每个哈希画成对应的方块。要让用户替换纹理，还需要知道各个面的贴图名、采样方向和原版像素。本目录统一承担服务端/构建期材质生成与浏览器端材质解压编译：

- `default-materials.zip`：可以直接绘制方块和附魔书。使用 `r2-core.js` 时，可将 ZIP 字节交给 `r2-materials.js` 的 `openMaterialPack`，也可解压后用 `assets` 指向其中的 `assets/` 目录。Go 宿主将自己的 ZIP 字节交给 `r2assets.OpenArchive`，通过返回对象读取条目。
- `material-info.zip`：保存原版图集、贴图配方，以及重算模型分类所用的三张基表。
- [r2-materials.js](scripts/build.mjs)（包名 `neomega-r2-materials`）：浏览器端独立 ESM 入口，提供 `openMaterialPack` 与 `compileMaterialPack`（在 Worker 中编译 Java / 基岩版材质包为 `TextureSet`）。

```js
import { compileMaterialPack } from "./r2-materials.js";

const info = new Uint8Array(await (await fetch("./material-info.zip")).arrayBuffer());
const set = await compileMaterialPack(info, fileInput.files[0], 128);
await session.setTextures(set);
```

基岩高度图按相邻纹素高度差以 1/16 强度生成法线，并按灰度差向内下沉（全量程对应 1/32 格）。

## 生成资源

在本目录执行 `GOWORK=off python3 resourcegen/generate.py --java 26.3` 即可取得该版本的全部资源。生成结果按版本和主题写进 `generated/`。只想查某个方块的俯视颜色时，可加 `--topic top-colors`。各主题的输入、使用者、工具依赖及完整命令见[资源生成说明](resourcegen/README.md)。

Go 宿主从应用自选的字节构造 `r2assets.OpenArchive`，按文件读取模型和纹理。材质包与前端的组合由[浏览器发布脚本](../scripts/release-browser/README.md)负责。客户端模型、纹理及社区模板的署名与许可见[来源说明](resourcegen/java-assets/NOTICE.md)。

## 物品图标图集

在本目录执行以下命令。输入可以是含有 `assets/<namespace>/` 的 Java 资源包目录、资源包 ZIP 或客户端 JAR。生成器只读取本地输入。

```sh
GOWORK=off go run ./resourcegen/java-assets/cmd items-atlas \
  -pack /path/to/pack.zip -out generated/icons
```

输出的 `items-atlas.png` 与 `items-atlas.json` 可以直接放进静态站点。完整的 `java-assets` 构建也在其输出目录生成这两个文件。依赖原版父模型或贴图的增量包可以先解包，再用 `build -jar /path/to/client.jar -overlay /path/to/pack` 合并生成。分发时随图集保留输入素材的来源与许可。

每个命名空间优先采用 `items/*.json` 声明的物品 ID。生成器选择静态 GUI 分支，解析模型继承与纹理别名，将 `layer0` 至 `layer4` 按顺序叠加并应用常量染色。方块模型采用 `particle` 贴图作为平面图标，省略该贴图时从模型面中选取一张。动画使用元数据指定的首帧，所有图标按最近邻采样缩放到 16×16。缺少现代物品声明时，从 `models/item/` 读取旧式模型。只有贴图的命名空间按 `textures/item/` 和 `textures/block/` 下的相对名称建立索引，同名时物品贴图优先。动态物品、缺模型或缺贴图的物品共享紫黑棋盘格。`item_render` 继续提供展示框使用的三维网格。

### 坐标格式

以下是只有一个可用图标的图集索引。所有矩形以 PNG 左上角为原点，`x`、`y`、`w`、`h` 的单位都是像素。宽、高分别取二次幂，相同输入产生相同的 PNG 和 JSON 字节。

```json
{
  "version": 1,
  "width": 32,
  "height": 16,
  "fallback": { "x": 0, "y": 0, "w": 16, "h": 16 },
  "items": { "minecraft:stone": { "x": 16, "y": 0, "w": 16, "h": 16 } }
}
```

### 在浏览器中绘制

将图集两份文件放进 `icons/`，页面提供一个 `<canvas>`。查询完整物品 ID 即可得到 Canvas 的源矩形，以及着色器可用的归一化 UV 起点 `u/v` 和宽高 `su/sv`。未知 ID 返回 `fallback`。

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

### 从 Go 生成

`neomega-view-utils/r2assets/resourcegen/java-assets/atlas` 的 `GenerateItemAtlas` 接受 `fs.FS`。目录可用 `os.DirFS(packDir)`，ZIP 可用 `zip.OpenReader` 返回的读取器。调用方也可以直接使用返回值的 `Image` 和 `Index.Items`。

```go
icons, err := atlas.GenerateItemAtlas(ctx, os.DirFS(packDir))
if err != nil {
    return err
}
return icons.Write(outputDir)
```
