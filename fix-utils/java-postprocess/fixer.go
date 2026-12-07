package fixer

import (
	"iter"

	"neomega-blocks/blockconv"
	"neomega-blocks/ir"
	"neomega-view-utils/fixer/solidtable"
)

// HorizontalBounds 按 X、Z 给出中心的水平范围，Min 包含、Max 不包含。
// 树叶用它保守处理可能由区域外原木维持的格子。
type HorizontalBounds struct{ Min, Max [2]int }

func (b HorizontalBounds) valid() bool {
	return b.Min[0] < b.Max[0] && b.Min[1] < b.Max[1]
}

// Input 将规则与存储分离。Blocks 仅遍历 accept 命中的中心格子，Get 查询中心及周围的原始数据。
// Blocks 可按调色板预筛选；accept 只看状态，存储方不需要了解具体修复规则。
// 缺失格必须返回空气和 false；整个调用期间输入保持不变。
type Input struct {
	Blocks func(accept func(ir.IRBlock) bool) iter.Seq2[[3]int, ir.IRBlock]
	Get    func(x, y, z int) (ir.IRBlock, bool)
	Bounds HorizontalBounds
}

type position struct{ x, y, z int }
type blockGetter func(x, y, z int) (ir.IRBlock, bool)
type target struct {
	pos   position
	state ir.IRBlock
}
type snapshot struct {
	get     blockGetter
	solid   map[ir.IRBlock]uint8
	targets []target
	bounds  HorizontalBounds
}

type pass struct {
	cares func(ir.IRBlock) bool
	run   func(snapshot) map[position]ir.IRBlock
}

type Fixer struct {
	schema blockconv.Schema
	states *blockconv.WaterloggedStates
	canon  *blockconv.CanonBlock[ir.IRBlock]
	solid  solidtable.Table
	passes []pass
}

// New 使用宿主选定的状态、默认属性和六面实心表构造邻接修复器。
// 除 solid 外，schema/states/defaults 均为必填只读表；solid 为 nil 时按空实心表处理。
func New(solid solidtable.Table, schema blockconv.Schema, states *blockconv.WaterloggedStates, defaults *blockconv.CanonBlock[ir.IRBlock]) *Fixer {
	if schema == nil || states == nil || defaults == nil {
		panic("fixer.New: schema, states, and defaults must be non-nil")
	}
	f := &Fixer{solid: solid, schema: schema, states: states, canon: defaults}
	f.passes = []pass{
		{cares: connectionTarget, run: f.connections},
		{cares: fireTarget, run: f.fireConnections},
		{cares: stairTarget, run: f.stairShapes},
		{cares: doorTarget, run: f.doorHalves},
		{cares: snowyTarget, run: f.snowyGround},
		{cares: redstoneTarget, run: f.redstoneConnections},
		{cares: leafTarget, run: f.leafDistances},
		{cares: plantTarget, run: f.plantHeads},
		{cares: campfireTarget, run: f.campfireSignal},
		{cares: noteBlockTarget, run: f.noteBlockInstrument},
	}
	return f
}

// [Contract] 1) 输入与外部邻居全程只读; 2) 10 个 pass 串行执行且每轮收齐改动后统一提交; 3) 仅返回与原始输入不同的中心格子修改。
func (f *Fixer) Fix(input Input) map[[3]int]ir.IRBlock {
	if input.Blocks == nil || input.Get == nil {
		panic("fixer.Fix: input.Blocks and input.Get must be non-nil")
	}
	completed := make(map[ir.IRBlock]ir.IRBlock)
	complete := func(state ir.IRBlock) ir.IRBlock {
		value, found := completed[state]
		if !found {
			value = f.completeBlock(state)
			completed[state] = value
		}
		return value
	}
	changes := make(map[[3]int]ir.IRBlock)
	var candidates []position
	relevant := make(map[ir.IRBlock]bool)
	// 筛选允许存储方先检查调色板，整片无目标数据无需逐格展开。
	accept := func(original ir.IRBlock) bool {
		state := complete(original)
		active, found := relevant[state]
		if !found {
			for _, pass := range f.passes {
				active = active || pass.cares(state)
			}
			relevant[state] = active
		}
		return active || state != original
	}
	for pos, original := range input.Blocks(accept) {
		state := complete(original)
		if state != original {
			changes[pos] = state
		}
		if relevant[state] {
			candidates = append(candidates, position{pos[0], pos[1], pos[2]})
		}
	}
	view := snapshot{solid: make(map[ir.IRBlock]uint8), bounds: input.Bounds}
	view.get = func(x, y, z int) (ir.IRBlock, bool) {
		if state, found := changes[[3]int{x, y, z}]; found {
			return state, true
		}
		state, found := input.Get(x, y, z)
		return complete(state), found
	}
	for _, pass := range f.passes {
		view.targets = view.targets[:0]
		matches := make(map[ir.IRBlock]bool)
		for _, pos := range candidates {
			state, _ := view.get(pos.x, pos.y, pos.z)
			active, found := matches[state]
			if !found {
				active = pass.cares(state)
				matches[state] = active
			}
			if active {
				view.targets = append(view.targets, target{pos, state})
			}
		}
		if len(view.targets) == 0 {
			continue
		}
		for pos, state := range pass.run(view) {
			changes[[3]int{pos.x, pos.y, pos.z}] = state
		}
	}
	for pos, state := range changes {
		if original, found := input.Get(pos[0], pos[1], pos[2]); found && state == original {
			delete(changes, pos)
		}
	}
	return changes
}

func (view snapshot) targetBlocks() iter.Seq2[position, ir.IRBlock] {
	return func(yield func(position, ir.IRBlock) bool) {
		for _, block := range view.targets {
			if !yield(block.pos, block.state) {
				return
			}
		}
	}
}

func withStates(block ir.IRBlock, states ir.IRStates) ir.IRBlock {
	return ir.IRBlock(block.NameWithNameSpace() + " " + string(states)).Tidy()
}

func boolString(v bool) string {
	if v {
		return "true"
	}
	return "false"
}

func (f *Fixer) completeBlock(block ir.IRBlock) ir.IRBlock {
	// 默认属性表不保留通用含水标记，补全时需单独传递原值。
	if _, ok := f.states.HashToBlock(block.Tidy().Hash()); ok {
		return block
	}
	states := block.States()
	waterlogged, wet := states.Get("waterlogged")
	source := ir.IRBlock(block.NameWithNameSpace() + " " + string(states.Delete("waterlogged")))
	completed, ok := f.canon.Convert(source)
	if !ok {
		return block
	}
	if wet {
		return withStates(completed, completed.States().Set("waterlogged", waterlogged))
	}
	return completed.Tidy()
}

func (f *Fixer) cachedFaces(block ir.IRBlock, cache map[ir.IRBlock]uint8) uint8 {
	// 面位按完整 Java 状态缓存，避免每个相邻格都重复计算 hash。
	if faces, exists := cache[block]; exists {
		return faces
	}
	faces := f.solid[block.Tidy().Hash()]
	cache[block] = faces
	return faces
}

func sideOffset(face solidtable.Face) position {
	// 方向编号与实心表的成对面位一致，Opposite 即反向。
	offset := [3]int{}
	offset[face/2] = 2*int(face%2) - 1
	return position{x: offset[0], y: offset[1], z: offset[2]}
}

func neighbour(get blockGetter, pos position, face solidtable.Face) (ir.IRBlock, bool) {
	// 单面规则只需提供方向，跨 section 与跨区块寻址统一交给取格函数。
	delta := sideOffset(face)
	return get(pos.x+delta.x, pos.y+delta.y, pos.z+delta.z)
}
