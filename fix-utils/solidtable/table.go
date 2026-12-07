package solidtable

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"maps"
	"math"
	"slices"
)

// Face 标识方块的六个面；数值与 NVST 位掩码下标一一对应，且成对面满足 face^1。
type Face uint8

const (
	West Face = iota
	East
	Down
	Up
	North
	South
)

// Opposite 返回当前面的正对面（west↔east、down↔up、north↔south）。
func (f Face) Opposite() Face { return f ^ 1 }

// Bit 返回该面在六面实心掩码中对应的位。
func (f Face) Bit() uint8 { return 1 << f }

// Table 按方块状态 32 位哈希保存六面实心位掩码（bit0..bit5 依次为 West..South）。
type Table map[uint32]uint8

// HasFace 查询指定状态哈希的 face 面是否为完整不透明实心面。
func (table Table) HasFace(hash uint32, face Face) bool {
	return table[hash]&face.Bit() != 0
}

const (
	// maxEntries 防止畸形 NVST 文件头声明超大条数导致异常分配。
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
	Solid uint8
}

// [Contract] 1) 小端 NVST v1 固定 12 字节头 + Count×5 字节条目; 2) 按 hash 升序写出保证确定性; 3) 位序 West..South=bit0..bit5 须与 solid-faces 生成器同步。
func (table Table) Encode(w io.Writer) error {
	if uint64(len(table)) > math.MaxUint32 {
		return fmt.Errorf("solidtable: entry count %d exceeds uint32", len(table))
	}
	buffer := bufio.NewWriter(w)
	if err := binary.Write(buffer, binary.LittleEndian, header{
		Magic:   [4]byte{'N', 'V', 'S', 'T'},
		Version: 1,
		Count:   uint32(len(table)),
	}); err != nil {
		return err
	}
	// 固定记录顺序，使重新生成的文件可直接比较。
	for _, hash := range slices.Sorted(maps.Keys(table)) {
		if err := binary.Write(buffer, binary.LittleEndian, entry{Hash: hash, Solid: table[hash]}); err != nil {
			return err
		}
	}
	return buffer.Flush()
}

// [Contract] 1) 校验魔数 NVST、版本 1 与条目数上限; 2) 限制初始 map 预分配避免畸形头触发 OOM; 3) 损坏或截断流必须返回 error。
func Decode(r io.Reader) (Table, error) {
	buffer := bufio.NewReader(r)
	var head header
	if err := binary.Read(buffer, binary.LittleEndian, &head); err != nil {
		return nil, err
	}
	if string(head.Magic[:]) != "NVST" {
		return nil, fmt.Errorf("invalid NVST magic")
	}
	if head.Version != 1 {
		return nil, fmt.Errorf("unsupported NVST version %d", head.Version)
	}
	if head.Count > maxEntries {
		return nil, fmt.Errorf("NVST entry count %d exceeds limit %d", head.Count, maxEntries)
	}
	table := make(Table, min(head.Count, initialMapHint))
	for range head.Count {
		var item entry
		if err := binary.Read(buffer, binary.LittleEndian, &item); err != nil {
			return nil, err
		}
		table[item.Hash] = item.Solid
	}
	return table, nil
}
