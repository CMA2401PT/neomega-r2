package fixer

import (
	"testing"

	"neomega-blocks/ir"
)

// 本文件中的测试不依赖外部 NEOMEGA_BLOCK_TABLES，确保任何环境下 go test 都能覆盖核心契约。

func TestNoteInstrumentStoneBeforeWood(t *testing.T) {
	cases := []struct {
		below, want string
	}{
		{"ender_chest", "basedrum"},
		{"stone_pressure_plate", "basedrum"},
		{"polished_blackstone_pressure_plate", "basedrum"},
		{"nether_brick_fence", "basedrum"},
		{"oak_pressure_plate", "bass"},
		{"oak_fence", "bass"},
		{"chest", "bass"},
		{"iron_door", "harp"},
		{"gold_block", "bell"},
	}
	for _, tc := range cases {
		if got := noteInstrument(tc.below); got != tc.want {
			t.Errorf("noteInstrument(%q) = %q, want %q", tc.below, got, tc.want)
		}
	}
}

func TestLeafDistancesZeroBoundsDoesNotClamp(t *testing.T) {
	leaf := ir.IRBlock(`minecraft:oak_leaves ["distance"="1","persistent"="false","waterlogged"="false"]`).Tidy()
	view := snapshot{
		get: func(x, y, z int) (ir.IRBlock, bool) {
			if x == 0 && y == 0 && z == 0 {
				return leaf, true
			}
			return "minecraft:air []", true
		},
		targets: []target{{pos: position{0, 0, 0}, state: leaf}},
		// 零值 HorizontalBounds 不应误把孤立树叶钳位为 6。
	}
	var f Fixer
	changes := f.leafDistances(view)
	got, ok := changes[position{0, 0, 0}]
	if !ok {
		t.Fatal("expected distance update for isolated leaf")
	}
	if !got.States().CheckKey("distance", "7") {
		t.Fatalf("expected distance=7 with zero bounds, got %s", got)
	}
}

func TestNewPanicsOnNilDependencies(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("expected panic when required dependencies are nil")
		}
	}()
	New(nil, nil, nil, nil)
}

func TestFixPanicsOnNilCallbacks(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("expected panic when Input.Blocks or Input.Get is nil")
		}
	}()
	var f Fixer
	f.Fix(Input{})
}
