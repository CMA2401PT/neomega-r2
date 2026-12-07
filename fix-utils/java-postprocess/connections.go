package fixer

import (
	"strings"

	"neomega-blocks/ir"
	"neomega-view-utils/fixer/solidtable"
)

var horizontal = [...]struct {
	name string
	side solidtable.Face
}{
	{name: "north", side: solidtable.North},
	{name: "east", side: solidtable.East},
	{name: "south", side: solidtable.South},
	{name: "west", side: solidtable.West},
}

func connectionTarget(block ir.IRBlock) bool {
	// 两种连接族共享筛选，邻居类别仍由各自规则判断。
	name := block.ShortName()
	return isFence(name) || isPane(name)
}

func (f *Fixer) connections(view snapshot) map[position]ir.IRBlock {
	// 栅栏与玻璃板共享四向遍历，连接条件仍按各自的方块类别判断。
	changes := make(map[position]ir.IRBlock)
	for pos, block := range view.targetBlocks() {
		name := block.ShortName()
		fence := isFence(name)
		properties, _ := f.schema.BlockProperties(block.NameWithNameSpace())
		states := block.States()
		for _, direction := range horizontal {
			if _, exists := properties[direction.name]; !exists {
				continue
			}
			other, _ := neighbour(view.get, pos, direction.side)
			// 实心位取邻居朝回当前格的面，Opposite 即成对面。
			attached := f.cachedFaces(other, view.solid)&direction.side.Opposite().Bit() != 0 || connects(name, fence, other, direction.name)
			states = states.Set(direction.name, boolString(attached))
		}
		updated := withStates(block, states)
		if updated != block {
			changes[pos] = updated
		}
	}
	return changes
}

func isFence(name string) bool {
	// 栅栏门的后缀不同，不能作为栅栏本体参与修复。
	return strings.HasSuffix(name, "_fence")
}

func isPane(name string) bool {
	// 玻璃板与铁栏杆共用连接规则，按名称归为同一组。
	return strings.HasSuffix(name, "_glass_pane") || name == "glass_pane" || name == "iron_bars"
}

func connects(name string, fence bool, neighbour ir.IRBlock, side string) bool {
	// 沿用原连接规则，保留木质与地狱砖栅栏的分组和栅栏门的横向连接。
	other := neighbour.ShortName()
	if fence {
		sameKind := isFence(other) && (name == "nether_brick_fence") == (other == "nether_brick_fence")
		gate := strings.HasSuffix(other, "_fence_gate")
		facing, _ := neighbour.States().Get("facing")
		acrossGate := ((facing == "north" || facing == "south") && (side == "east" || side == "west")) ||
			((facing == "east" || facing == "west") && (side == "north" || side == "south"))
		return sameKind || (gate && acrossGate)
	}
	return isPane(other) || other == "glass" || other == "tinted_glass" || strings.HasSuffix(other, "_stained_glass") || strings.HasSuffix(other, "_wall")
}
