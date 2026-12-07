# R2 浏览器材质包二进制协议（SSOT）

> 本文档是 `assets-utils/resourcegen/browser-materials`（Go 生产端）、`assets-utils/src/build.ts`（TS 编译端）与 `r2-core/src/render/{resources,voxels}.ts` + `r2-core/shaders/ray.glsl`（GPU 消费端）之间的**唯一事实源**。修改任意字段偏移或位标志时，必须三方同步并更新本文件。

---

## 1. 两份 ZIP 归档的职责边界

| 归档 | 消费者 | 包含文件 |
| --- | --- | --- |
| `default-materials.zip` | `r2-core`（经 `openMaterialPack` 或解压目录） / Go `r2assets.Archive` | `assets/` 下的 `textures-info.json`、`catalog.json`、`states.bin`、`headers.bin`、`fast.bin`、`quad-records.bin`、`quad-references.bin`、`surface-{layers,normals,specular}.bin`、`atlas-{color,normals,specular}.bin`、`THIRD_PARTY_NOTICES.txt` |
| `material-info.zip` | `assets-utils` 的 `compileMaterialPack`（运行时重编译用户材质包） | `textures.json`、`base-atlas.png`、`base-catalog.json`、`base-fast.bin`、`base-quad-records.bin` |

所有多字节数值均采用 **小端序（Little-Endian）**。

---

## 2. `headers.bin` 与 `Model.kind`

每个模型占 **4 个 `u32`（16 字节）**：

| 槽位 | 类型 | 含义 |
| --- | --- | --- |
| `[0]` | `u32` | `kind`：`0` = 空气/不可见，`1` = 完整六面立方体（无半透明孔），`2` = 通用四边形网格，`3` = 含镂空/透明孔的六面立方体（禁用均匀合并） |
| `[1]` | `u32` | `offset`：立方体（kind 1/3）为 `fast.bin` 中的 `vec4` 起始下标（乘 4 得 `f32` 下标）；网格（kind 2）为 `quad-references.bin` 起始条下标 |
| `[2]` | `u32` | `count`：立方体恒为 `6`；网格为当前格登记的 `quadReference` 条数 |
| `[3]` | `u32` | `group`：同类邻接面剔除组 ID（如流体、同色玻璃） |

---

## 3. `fast.bin`（立方体六面表）

每个立方体模型连续存放 **6 个面**（面序固定：`0=-X, 1=+X, 2=-Y, 3=+Y, 4=-Z, 5=+Z`）。  
每个面占 **16 个 `f32`（4 个 `vec4`，64 字节）**：

| `f32` 偏移 | 所属 `vec4` | 含义 |
| --- | --- | --- |
| `0..5` | `vec4[0]`, `vec4[1].xy` | 2D 仿射 UV 变换 `[u0, v0, du_a, dv_a, du_b, dv_b]`（轴序：`X→yz, Y→zx, Z→xy`）；多层烘焙面固定为 `[0, 0, 1, 0, 0, 1]` |
| `6` | `vec4[1].z` | `layer`：在 `surface-*.bin` 中的 2D 数组层号（`< 0` 表示无贴图） |
| `7` | `vec4[1].w` | `flags`（位掩码，**来自 `cube-materials`**）：`bit 0 (1)` = `Blend`（半透明混合），`bit 1 (2)` = `Unlit`（无光照自发光） |
| `8..10` | `vec4[2].xyz` | 线性空间染色 `tint`（RGB） |
| `11` | `vec4[2].w` | 基础不透明度 `opacity` |
| `12..14` | `vec4[3].xyz` | sRGB 归一化代表色（`0..1`，供体素档与远景代表色，由 `build.ts` 按目标材质重算） |
| `15` | `vec4[3].w` | 代表不透明度（`color.alpha[mode] * opacity`，由 `build.ts` 重算） |

---

## 4. `quad-references.bin` 与 `quad-records.bin`（通用网格）

### `quad-references.bin`（每条 4 个 `u32`，16 字节）
用于逐格快速求交筛选：

| 槽位 | 类型 | 含义 |
| --- | --- | --- |
| `[0]` | `u32` | 八面体编码单位法线（两个 `snorm16`，对应 GLSL `unpackSnorm2x16`） |
| `[1]` | `u32` | 平面常数 `d = dot(decodedNormal, P0)` 的 IEEE-754 `f32` 位模式 |
| `[2]` | `u32` | 指向 `quad-records.bin` 的去重记录编号 `recordID` |
| `[3]` | `u32` | 双面标志（`flags & 1`） |

### `quad-records.bin`（每条 28 个 `f32`，7 个 `vec4`，112 字节）
仅在射线命中平面后读取：

| `f32` 偏移 | 所属 `vec4` | 含义 |
| --- | --- | --- |
| `0..3` | `vec4[0]` | 对偶基向量 `U` 与偏移 `-dot(U, P0)` |
| `4..7` | `vec4[1]` | 对偶基向量 `V` 与偏移 `-dot(V, P0)` |
| `8..11` | `vec4[2]` | `uv0.xy`、`uv1 - uv0` |
| `12..13` | `vec4[3].xy` | `uv3 - uv0` |
| `14` | `vec4[3].z` | `mode`：`0` = Opaque，`1` = Cutout（`build.ts` 按新图集透明像素 `< 26` 自动升级），`2` = Blend（保持不变） |
| `15` | `vec4[3].w` | `flags`（位掩码，**注意与 `fast.bin` 不同**）：`bit 0 (1)` = `DoubleSided`，`bit 1 (2)` = `Unlit` |
| `16..19` | `vec4[4]` | 图集归一化矩形 `[u, v, w, h]`（由 `build.ts` 覆写为编译后图集坐标） |
| `20..23` | `vec4[5]` | 线性染色 RGB + `opacity` |
| `24..27` | `vec4[6]` | 光照法线 `shadeNormal.xyz` + 保留 `0` |

> [!WARNING]
> **Flags 位义差异红线**：`fast.bin`（`cube-materials`）的 `bit 0` 表示 **`Blend`**；`quad-records.bin` 的 `bit 0` 表示 **`DoubleSided`**。两者 `bit 1` 均表示 `Unlit`。

---

## 5. `states.bin` 与纹理二进制

- **`states.bin`**（编解码见 `assets-utils/internal/modeldata/states.go` 与 `r2-core/src/scene/codec.ts`）：按 `hash` 升序排列的 `(u32 blockHash, u32 modelID)` 二分查找表（每条 8 字节）。
- **`surface-{layers,normals,specular}.bin`**：2D 纹理数组（`layers` 层，每层边长 `side`，`levels = 1 + log2(side)` 级 mipmap），按 **mip 级别优先** 排放——先放 mip 0 的全部 `layers` 层，再放 mip 1 的全部 `layers` 层，每像素 4 字节 RGBA8。颜色通道采用线性预乘 sRGB 降采样，法线与高光采用线性独立平均；镂空裁切阈值统一为 `alpha < 26`（约 `0.1 * 255`）。
- **`atlas-{color,normals,specular}.bin`**：二维 RGBA8 紧密排列图集（尺寸 `atlasWidth × atlasHeight`，宽高均为二次幂），三个通道共享 `textures.json` / `quad-records.bin` 的归一化矩形。
- **`textures-info.json`**：`{ side, levels, layers, atlasWidth, atlasHeight }`。
- **`catalog.json`**：`{ models, water, statistics, unsupported? }`，其中 `models[i]` 与 `headers.bin` 第 `i` 条一一对应，并携带跨格 `fragments` 列表供 `r2-core` 准备线程将跨格表面登记到邻格。
