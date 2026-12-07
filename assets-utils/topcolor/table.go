package topcolor

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"maps"
	"math"
	"slices"

	"neomega-blocks/ir"
)

// Table 是 Java 状态哈希到不透明 sRGB 的表，颜色放在低 24 位 0xRRGGBB。
// 颜色在建表时算好；是否可见由渲染结果的 Alpha 表示，RGB 为 0 仍是有效的黑色。
type Table map[uint32]uint32

const (
	maxEntries     = 1 << 24
	initialMapHint = 1 << 16
)

type header struct {
	Magic   [4]byte
	Version uint32
	Count   uint32
}

type entry struct {
	Hash  uint32
	Color uint32
}

func (t Table) Encode(w io.Writer) error {
	if uint64(len(t)) > math.MaxUint32 {
		return fmt.Errorf("topcolor: entry count %d exceeds uint32", len(t))
	}
	// 固定记录顺序，使相同颜色表重新生成后的字节保持一致。
	buffer := bufio.NewWriter(w)
	if err := binary.Write(buffer, binary.LittleEndian, header{
		Magic:   [4]byte{'N', 'V', 'C', 'L'},
		Version: 1,
		Count:   uint32(len(t)),
	}); err != nil {
		return err
	}
	for _, hash := range slices.Sorted(maps.Keys(t)) {
		if err := binary.Write(buffer, binary.LittleEndian, entry{Hash: hash, Color: t[hash]}); err != nil {
			return err
		}
	}
	return buffer.Flush()
}

// [Contract] 1) 校验魔数 NVCL、版本 1 与条目上限; 2) 限制初始 map 预分配避免畸形头触发 OOM; 3) 截断或损坏输入必返回 error。
func Decode(r io.Reader) (Table, error) {
	// 只识别文件格式，状态是否可用由调用方查色时决定。
	buffer := bufio.NewReader(r)
	var head header
	if err := binary.Read(buffer, binary.LittleEndian, &head); err != nil {
		return nil, err
	}
	if string(head.Magic[:]) != "NVCL" {
		return nil, fmt.Errorf("invalid NVCL magic")
	}
	if head.Version != 1 {
		return nil, fmt.Errorf("unsupported NVCL version %d", head.Version)
	}
	if head.Count > maxEntries {
		return nil, fmt.Errorf("NVCL entry count %d exceeds limit %d", head.Count, maxEntries)
	}
	table := make(Table, min(head.Count, initialMapHint))
	for range head.Count {
		var item entry
		if err := binary.Read(buffer, binary.LittleEndian, &item); err != nil {
			return nil, err
		}
		table[item.Hash] = item.Color
	}
	return table, nil
}

func (t Table) Color(block ir.IRBlock) (uint32, bool) {
	// 去除 waterlogged 后按哈希查表（旧版本历史哈希已在建表期并入索引）；
	// 没有颜色时返回 false，调用方自己决定回退色。空气不在表里。
	target := ir.IRBlock(block.NameWithNameSpace() + " " + string(block.States().Delete("waterlogged"))).Tidy()
	color, ok := t[target.Hash()]
	return color, ok
}
