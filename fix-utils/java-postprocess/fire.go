package fixer

import (
	"neomega-blocks/ir"
	"neomega-view-utils/fixer/solidtable"
)

func fireTarget(block ir.IRBlock) bool {
	// 灵魂火没有这组附着属性。
	return block.NameWithNameSpace() == "minecraft:fire"
}

func (f *Fixer) fireConnections(view snapshot) map[position]ir.IRBlock {
	// 火的附着方向依赖邻居朝回当前格的面，保留状态中的燃烧年龄。
	changes := make(map[position]ir.IRBlock)
	properties, _ := f.schema.BlockProperties("minecraft:fire")
	for pos, block := range view.targetBlocks() {
		states := block.States()
		for _, direction := range [...]struct {
			name string
			side solidtable.Face
		}{
			{name: "north", side: solidtable.North},
			{name: "east", side: solidtable.East},
			{name: "south", side: solidtable.South},
			{name: "west", side: solidtable.West},
			{name: "up", side: solidtable.Up},
		} {
			if _, exists := properties[direction.name]; !exists {
				continue
			}
			// 用实心面近似附着；Opposite 是邻居朝回火的那一面。
			other, _ := neighbour(view.get, pos, direction.side)
			attached := f.cachedFaces(other, view.solid)&direction.side.Opposite().Bit() != 0
			states = states.Set(direction.name, boolString(attached))
		}
		updated := withStates(block, states)
		if updated != block {
			changes[pos] = updated
		}
	}
	return changes
}
