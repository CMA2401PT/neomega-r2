package geometry

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestDecodeTablesRejectsCorruptHeadersAndIndices(t *testing.T) {
	// 1. 头部声明超大数量时应立即拒绝，不触发 OOM。
	var oversized bytes.Buffer
	_ = binary.Write(&oversized, binary.LittleEndian, tableHeader{
		Magic:      [4]byte{'N', 'V', 'G', 'T'},
		Version:    tableVersion,
		BlockWidth: 4,
		Surfaces:   0xffffffff,
	})
	if _, err := DecodeTables[uint32](&oversized); err == nil {
		t.Fatal("expected error for oversized NVGT surfaces count")
	}

	// 2. Quad 引用越界的 vec3s/surfaces 索引时必须返回错误而不是 panic。
	var badIndex bytes.Buffer
	_ = binary.Write(&badIndex, binary.LittleEndian, tableHeader{
		Magic:      [4]byte{'N', 'V', 'G', 'T'},
		Version:    tableVersion,
		BlockWidth: 4,
		Shapes:     1,
	})
	_ = binary.Write(&badIndex, binary.LittleEndian, uint32(0)) // CullGroup
	_ = binary.Write(&badIndex, binary.LittleEndian, uint32(1)) // 1 quad
	_ = binary.Write(&badIndex, binary.LittleEndian, wireQuad{
		Normal:  99, // vec3s 为空，越界
		Surface: 0,
	})
	if _, err := DecodeTables[uint32](&badIndex); err == nil {
		t.Fatal("expected error for out-of-range NVGT quad dictionary index")
	}
}
