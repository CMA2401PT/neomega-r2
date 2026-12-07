# `java-postprocess` (`package fixer`)

本包提供 Java 方块邻接修复引擎，总体架构、核心不变量、接口签名与测试命令见上级 [fix-utils/README.md](../README.md)。

## 职责速览

- **入口**：`fixer.New(solid, schema, states, defaults)` 构造只读可复用实例，`(*Fixer).Fix(Input)` 返回中心格子的最终状态变更映射 `map[[3]int]ir.IRBlock`。
- **筛选加速**：`Input.Blocks(accept)` 允许调用方先按调色板过滤，直接跳过不含目标方块的区域。
- **规则与限制**：10 个串行 pass 的执行顺序、邻居约定与未覆盖项（`powered`、坡道红石、床颜色）详见 [FIXER.md](FIXER.md)。
- **端到端示例**：见 [../example/README.md](../example/README.md) 与 [../example/main.go](../example/main.go)；实心面表生成见 [../../assets-utils/resourcegen/README.md](../../assets-utils/resourcegen/README.md)。
