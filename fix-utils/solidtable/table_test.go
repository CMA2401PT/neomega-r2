package solidtable

import (
	"bytes"
	"encoding/binary"
	"maps"
	"testing"
)

func TestWireFormat(t *testing.T) {
	// 独立样本固定小端布局和每条五字节，避免只验证编解码彼此一致。
	wire := []byte{
		'N', 'V', 'S', 'T', 1, 0, 0, 0, 2, 0, 0, 0,
		4, 3, 2, 1, 0x3f,
		8, 7, 6, 5, 0x10,
	}
	want := Table{0x01020304: 0x3f, 0x05060708: 0x10}
	got, err := Decode(bytes.NewReader(wire))
	if err != nil || !maps.Equal(got, want) {
		t.Fatalf("decoded %v, error %v", got, err)
	}
	if !got.HasFace(0x05060708, North) || got.HasFace(0x05060708, South) {
		t.Fatalf("unexpected face mask lookup for 0x05060708")
	}
	if West.Opposite() != East || Down.Opposite() != Up || North.Opposite() != South {
		t.Fatalf("unexpected opposite faces")
	}
	var encoded bytes.Buffer
	if err := want.Encode(&encoded); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(encoded.Bytes(), wire) {
		t.Fatalf("encoded %x, want %x", encoded.Bytes(), wire)
	}
}

func TestDecodeRejectsCorruptHeaders(t *testing.T) {
	// 超大条目数（0xffffffff）必须立即报错，不得盲目按文件头长度分配内存。
	var huge bytes.Buffer
	_ = binary.Write(&huge, binary.LittleEndian, header{
		Magic:   [4]byte{'N', 'V', 'S', 'T'},
		Version: 1,
		Count:   0xffffffff,
	})
	if _, err := Decode(&huge); err == nil {
		t.Fatal("expected error for oversized NVST count")
	}

	// 合法上限内但被截断的流也应返回 EOF 错误而非 panic/OOM。
	var truncated bytes.Buffer
	_ = binary.Write(&truncated, binary.LittleEndian, header{
		Magic:   [4]byte{'N', 'V', 'S', 'T'},
		Version: 1,
		Count:   1000,
	})
	if _, err := Decode(&truncated); err == nil {
		t.Fatal("expected error for truncated NVST stream")
	}
}
