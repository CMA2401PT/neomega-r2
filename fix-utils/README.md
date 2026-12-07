# Java 方块邻接修复 (`neomega-view-utils/fixer`)

`fix-utils` 在方块转换为 Java 状态之后，结合周围方块与六面实心表补全默认属性并重算邻接相关属性（栅栏/玻璃板连接、火附着、楼梯拐角、门上下半互补、含雪、保守红石线、树叶距离、藤蔓/海带茎头、营火信号烟与音符盒乐器）。它只返回待修改的位置与新状态，不耦合任何存档存储格式或渲染器。

## 核心不变量

1. **只读输入、串行快照**：`Fix(Input)` 期间输入快照与外部邻居保持只读；10 个 pass 按固定顺序串行执行，每轮收齐全部改动后再提交给下一轮读取，消除同轮遍历顺序依赖。
2. **可复用无状态实例**：`fixer.New(solid, schema, states, defaults)` 构造的 `*Fixer` 仅持有只读查表，可在多个区块/任务间复用；所有参数均须非 nil（构造期显式校验）。
3. **半开水平范围语义**：`Input.Bounds` 使用左闭右开 `[Min, Max)` 的 X/Z 坐标；树叶 pass 据此判断边界 6 格内是否可能由区域外原木维持。未提供有效边界（空范围）时不误判为边界内。
4. **解码边界安全**：`solidtable.Decode` 校验魔数、版本、条目上限与流长度，拒绝畸形输入导致异常分配。

## 自上而下正门地图

| Go 包 | 导入路径 | 职责 |
| --- | --- | --- |
| `fixer` | `neomega-view-utils/fixer/java-postprocess` | 核心多 pass 修复引擎：`New(...)`、`(*Fixer).Fix(Input)`、`Input`、`HorizontalBounds` |
| `solidtable` | `neomega-view-utils/fixer/solidtable` | 六面实心表（`NVST` v1）编解码、六向面位常量与 `HasFace()` 查询 |
| `example` | `fix-utils/example` | 从生成资源到执行修复并输出变更的完整可运行示例（见 [example/README.md](example/README.md)） |

## 核心接口签名

```go
// neomega-view-utils/fixer/java-postprocess
type HorizontalBounds struct {
	Min [2]int // X, Z 左闭界
	Max [2]int // X, Z 右开界
}

type Input struct {
	Bounds HorizontalBounds
	Blocks func(accept func(ir.IRBlock) bool) iter.Seq2[[3]int, ir.IRBlock]
	Get    func(x, y, z int) (ir.IRBlock, bool)
}

func New(solid solidtable.Table, schema blockconv.Schema, states *blockconv.WaterloggedStates, defaults *blockconv.CanonBlock[ir.IRBlock]) *Fixer
func (f *Fixer) Fix(input Input) map[[3]int]ir.IRBlock
```

## 最小可运行闭环与深潜索引

完整可执行示例见 [example/main.go](example/main.go)（说明见 [example/README.md](example/README.md)）；各 pass 的规则、顺序与原版近似边界详见 [java-postprocess/FIXER.md](java-postprocess/FIXER.md)。

验证命令：

```sh
GOWORK=off go vet ./...
GOWORK=off go test -race ./...
# 传入方块表以运行全量真实状态测试（含双向表时额外运行门往返用例）：
NEOMEGA_BLOCK_TABLES=../assets-utils/generated/26.3/java-blocks GOWORK=off go test -race ./...
```
