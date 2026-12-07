# 生成 Java 渲染与修复资源

`resourcegen/generate.py` 接收目标 Java 版本，从客户端 JAR 提取模型和纹理，用同版本 Java 方块状态烘焙几何并按需派生下游资源。每个主题只构建所需前置阶段，最终写入 `<输出根>/<Java版本>/<主题>/`。

| 主题 | 输入 | 产物与用途 |
| --- | --- | --- |
| `java-blocks` | `neomega-blocks` 的 Java 状态、兼容映射、属性域与默认属性 | 供 `fix-utils` 构造查询的 4 份方块表。 |
| [java-assets](java-assets/README.md) | 客户端 JAR 与特殊方块模板 | `blockstates.json`、`models.json`、`block-renderers.json`、`block-atlas.{png,json}`、`items-atlas.{png,json}`。 |
| [block-geometry](block-geometry/tables.go) | 客户端资源与单层方块状态 | `block-geometry.nvtables` 与 `static-block-renderers.json`。 |
| [solid-faces](solid-faces/generate.go) | 方块几何 | `solid-faces.nvsolid`（每状态 6 位实心面标志，供邻接修复查询）。 |
| [top-colors](top-colors/color.go) | 方块几何与图集像素 | `top-colors.nvcolor`（俯视代表色）。 |
| [item-models](item-models/generate.go) | 物品定义、模型与图集 | `static-item-models.json.gz`（展示框静态 3D 物品网格）。 |
| [cube-materials](cube-materials/generate.go) | 状态、几何、俯视颜色与图集 | `cube-materials.bin`（完整六面立方体材质）。 |
| [browser-materials](browser-materials/recipe.go) | 状态映射、几何、六面材质与客户端纹理 | `default-materials.zip`、`material-info.zip`、`THIRD_PARTY_NOTICES.txt`（格式见 [MATERIAL_FORMAT.md](../MATERIAL_FORMAT.md)）。 |

## 运行方式

在 `neomega-r2/assets-utils` 目录执行（需要 Go 1.25.5+、Python 3.10+、uv 与同级 `neomega-blocks`/`neomega-nbt`；生成 `browser-materials` 另需 Node.js 24+ 与根 `npm ci`；`generate.py` 会自动为 Go 子进程注入 `GOWORK=off`）：

```sh
npm ci --prefix ..
python3 resourcegen/generate.py --java 26.3 --out generated
```

只生成 `fix-utils` 所需文件（无需 Node.js）：

```sh
python3 resourcegen/generate.py --java 26.3 --out generated \
  --topic java-blocks --topic solid-faces
```

可选参数：
- `--jar /path/to/client.jar`：复用本地客户端 JAR；
- `--templates /path/to/templates`：覆盖默认特殊方块模板目录（默认见 [special/templates](java-assets/special/templates/README.md)）；
- `--blocks /path/to/neomega-blocks`：覆盖默认的同级 `neomega-blocks` 仓库路径。

Python 宿主（如 `neomega-viewer-r2`、`neomega-r3`）也可通过 `runpy.run_path(... )["generate"](java=..., topics=..., blocks=..., out=...)` 直接调用。分发生成产物时须保留原始来源与许可声明（[java-assets/NOTICE.md](java-assets/NOTICE.md)）。
