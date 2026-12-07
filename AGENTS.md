# 维护 neomega-r2

本仓是 **neOmega R2** 的纯渲染器、材质编译工具与 Java 方块后处理修复库（不含终端启动器、存档选择器或离线导出服务，见工作区 `apps/neomega-viewer-r2`）。模块架构与用户入口见 [README.md](README.md)。

## 依赖铁律（严格单向 DAG）

```text
fix-utils/solidtable ◀── fix-utils/java-postprocess
        ▲
        │
assets-utils (Go r2assets & resourcegen / TS neomega-r2-materials)
        ▲                                      │
        │ (类型引用)                            │ (运行时读包/编译)
r2-core (零运行时依赖: WebGPU 渲染核心 + WorldSession)
        ▲
        ├── r2-mc (Java 特殊方块 / 实体 / 物品外观)
        │      ▲
        └──────┴── r2-frontend (compositor + layers + UI / mount)
                       ▲
                       └── scripts/release-browser (web / standalone 装配)
```

- **绝对禁止反向导入**：`r2-core` 不得依赖 `r2-mc`、`r2-frontend`、`assets-utils` 或 `examples/`；`r2-frontend/compositor` 与 `layers` 不得依赖 `ui`、`r2-mc` 或 `r2-materials`；`fix-utils` 运行时 Go 代码不得依赖 `assets-utils` 或几何渲染表。
- **跨模块只走正门**：外部与兄弟包只能通过包导出（`neomega-r2-core`、`neomega-r2-mc`、`neomega-r2-materials`、`neomega-r2-frontend`、`neomega-r2-frontend/compositor`、`neomega-r2-frontend/ui`、`neomega-view-utils/r2assets`、`neomega-view-utils/fixer/{java-postprocess,solidtable}`）访问，严禁直掏 `dist/` 或私有子文件。

## 高频任务路由表

| 想新增或修改什么 | 先读哪 1 篇文档 | 改哪 2～3 个正门/核心文件 | 必须同步对齐处与验证 |
| --- | --- | --- | --- |
| 修改 R2 浏览器材质二进制表（`fast.bin` / `quad-records.bin` / `headers.bin` / Flags） | [MATERIAL_FORMAT.md](assets-utils/MATERIAL_FORMAT.md) | `assets-utils/resourcegen/browser-materials/{recipe,quad,textures}.go`、`assets-utils/src/build.ts`、`r2-core/src/render/{resources,voxels}.ts` | `r2-core/shaders/ray.glsl`、`assets-utils/bundle_test.go`、`assets-utils/tests/materials.test.mjs` |
| 修改区域二进制编码（`TLP4`）或近景半径裁剪 | [r2-core/README.md](r2-core/README.md) | `r2-core/src/scene/codec.ts`、`r2-core/src/scene/prepare.ts`、`r2-core/src/source/memory.ts` | `r2-mc/src/world.ts`、`r2-frontend/src/ui/viewport/viewer-world.ts`、`r2-core/tests/{scene,source}.test.mjs` |
| 修改射线遍历 / 着色器 / 渲染档位 | [r2-core/README.md](r2-core/README.md) | `r2-core/shaders/*.glsl`、`r2-core/src/render/{programs,uniforms,dispatch,renderer}.ts` | 必须通过 `r2-core/tests/webgpu-compile.test.mjs`（单 `march`/`sunVisibility` 调用点）与 `npm -w r2-core run build` |
| 新增 Java 特殊方块或实体外观 | [r2-mc/README.md](r2-mc/README.md) | `r2-mc/src/special-blocks/blocks.ts` 或 `r2-mc/src/entities/entities.ts`、`r2-mc/src/world.ts` | 保持 `"block/"`/`"entity/"`/`"custom/"` 键前缀分域；补 `r2-mc/tests/` |
| 修改后处理（降噪 / WebSR / 叠加图层）或 UI 视图 | [r2-frontend/README.md](r2-frontend/README.md) | `r2-frontend/src/compositor.ts` 或 `r2-frontend/src/ui.ts`、`src/ui/viewport/view.ts` | 同步 `r2-frontend/src/index.ts` 与 `scripts/release-browser/{assemble,player}.mjs`；补 `r2-frontend/tests/` |
| 新增/修改 Java 方块邻接修复 pass | [FIXER.md](fix-utils/java-postprocess/FIXER.md) | `fix-utils/java-postprocess/fixer.go` + 对应 pass 文件 | `fix-utils/java-postprocess/*_test.go`（含 `NEOMEGA_BLOCK_TABLES` 真实表测试） |
| 修改 Java 资源提取 / NVGT 几何 / 物品图集 | [resourcegen/README.md](assets-utils/resourcegen/README.md) 与 [FORMAT.md](assets-utils/geometry/FORMAT.md) | `assets-utils/resourcegen/generate.py`、`resourcegen/compile/main.go`、`geometry/codec.go` | 保持 `generate.py` 的 `generate(java, topics, blocks, out)` Python 调用契约（供 `neomega-viewer-r2` 与 `neomega-r3` 复用） |

## 红线清单

1. **着色器与 GPU 热路径**：`ray.glsl` 的 `march()` / `sunVisibility()` 必须保持全 WGSL 单调用点（防驱动展开爆炸，由 `webgpu-compile.test.mjs` 门禁检查）；`locate()` 必须保持单出口 `return`（防 D3D 校验错误）；每帧热路径禁止无意义的临时数组/`JSON.stringify`/装箱分配。
2. **零拷贝与缓冲区所有权**：`sink.region()` 会把 `ArrayBuffer` 转移至 Worker（主线程即刻失效），任何复用子区块数据的逻辑必须在转移前 `.slice()`；`r2assets.OpenGzip` 与 `gzip-asset.mjs` 仅包装 `DEFLATE` 条目，禁止静默包装未压缩条目。
3. **二进制解码安全**：Go 侧 `Decode` / `DecodeTables` 严禁盲信文件头 `uint32` 数量直接分配或越界索引，损坏输入必须返回 `error` 而非 panic/OOM。
4. **错误隔离**：`r2-mc` SNBT 解析遇到任意畸形或超深嵌套输入必须抛出 `SyntaxError`；`WeakMap` 异步资源缓存失败时必须驱逐拒绝的 Promise，禁止永久毒化；非法参数/未编译渲染档位必须显式报错，禁止静默返回。
5. **下游兼容性**：`apps/neomega-viewer-r2` 与 `neomega-r3` 依赖 Go 路径 `neomega-view-utils/fixer/{java-postprocess,solidtable}`、`neomega-view-utils/r2assets`、Python `generate.py` 接口、`assemble.mjs web` CLI 以及 `neomega-r2-{core,mc,materials,frontend}` 既有公开符号；变更须保持兼容或原子化同步下游。
6. **源码 `[Contract]` 锚点**：在修改带有 `// [Contract]` 注释的函数前，必须核对其列出的全部不变量与同步点。

## 一键门禁命令

需要 Node.js 24+、Go 1.25.5+、Python 3.10+（仓库内 `GOWORK=off` 确保不误读外层 `go.work`）：

```sh
# 1. JS/TS 全量构建、类型检查与单元测试
npm run build && npm run check && npm test

# 2. Go 静态检查、竞态测试与单元测试
(cd assets-utils && GOWORK=off go vet ./... && GOWORK=off go test -race ./...)
(cd fix-utils && GOWORK=off go vet ./... && GOWORK=off go test -race ./...)

# 3. 含生成资源的完整验收（可选，需要生成 Java 26.3 资源）
GOWORK=off python3 assets-utils/resourcegen/generate.py --java 26.3
R2_GENERATED="$PWD/assets-utils/generated/26.3" \
NEOMEGA_BLOCK_TABLES="$PWD/assets-utils/generated/26.3/java-blocks" \
  sh -c 'npm test && (cd assets-utils && GOWORK=off go test ./...) && (cd fix-utils && GOWORK=off go test ./...)'
```
