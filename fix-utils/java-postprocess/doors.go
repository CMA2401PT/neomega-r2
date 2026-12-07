package fixer

import (
	"strings"

	"neomega-blocks/ir"
	"neomega-view-utils/fixer/solidtable"
)

func doorTarget(block ir.IRBlock) bool {
	// 活板门没有上下伙伴，不能参与门的互补。
	return strings.HasSuffix(block.ShortName(), "_door")
}

func (f *Fixer) doorHalves(view snapshot) map[position]ir.IRBlock {
	// 往返后两半保留的信息互补，统一返回改动才能让两半都读取原始伙伴状态。
	changes := make(map[position]ir.IRBlock)
	for pos, block := range view.targetBlocks() {
		states := block.States()
		side, partnerHalf := solidtable.Down, "lower"
		properties := []string{"facing", "open"}
		if states.CheckKey("half", "lower") {
			side, partnerHalf = solidtable.Up, "upper"
			properties = []string{"hinge"}
		}
		partner, exists := neighbour(view.get, pos, side)
		if !exists || partner.NameWithNameSpace() != block.NameWithNameSpace() {
			continue
		}
		partnerStates := partner.States()
		if !partnerStates.CheckKey("half", partnerHalf) {
			continue
		}
		for _, property := range properties {
			if value, found := partnerStates.Get(property); found {
				states = states.Set(property, value)
			}
		}
		updated := withStates(block, states)
		if updated != block {
			changes[pos] = updated
		}
	}
	return changes
}
