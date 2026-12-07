package geometry

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"maps"
	"math"
	"math/bits"
	"slices"

	"neomega-view-utils/r2assets/geometry/material"
)

const (
	tableMagic       = "NVGT"
	tableVersion     = 2
	maxTableCount    = 1 << 24
	maxTextBytes     = 1 << 20
	maxPerItemCount  = 1 << 16
	initialMapHint   = 1 << 14
)

type tableHeader struct {
	Magic      [4]byte
	Version    uint16
	BlockWidth uint8
	Reserved   uint8
	Indexes    uint32
	Shapes     uint32
	FullHeight uint32
	Surfaces   uint32
	Vec3s      uint32
	Vec2s      uint32
}

type wireQuad struct {
	// 向量引用保留字典中的 float64 精度，避免改变裁切与合并判定。
	Positions   [4]uint32
	Normal      uint32
	ShadeNormal uint32
	UV          [4]uint32
	Color       [3]float32
	Surface     uint32
	CullFace    CullFace
}

type wireBoundary struct {
	Quad uint32
	Min  Vec2
	Max  Vec2
}

func blockWidth[B BlockID]() uint8 {
	return uint8(bits.Len64(uint64(^B(0))) / 8)
}

// [Contract] 1) 确定性排序写 NVGT v2（详见 geometry/FORMAT.md）; 2) 向量按位去重保留 -0.0; 3) BlockWidth 严格匹配 B 位宽。
func (tables *Tables[B]) Encode(w io.Writer) error {
	// 共享重复向量和材质，在保留数值精度的同时减小文件。
	vec3s := []Vec3{}
	vec2s := []Vec2{}
	vec3IDs := map[[3]uint64]uint32{}
	vec2IDs := map[[2]uint64]uint32{}
	add3 := func(value Vec3) {
		key := vec3Key(value)
		if _, ok := vec3IDs[key]; !ok {
			vec3IDs[key] = uint32(len(vec3s))
			vec3s = append(vec3s, value)
		}
	}
	add2 := func(value Vec2) {
		key := vec2Key(value)
		if _, ok := vec2IDs[key]; !ok {
			vec2IDs[key] = uint32(len(vec2s))
			vec2s = append(vec2s, value)
		}
	}
	surfaces := []material.Surface{}
	surfaceIDs := map[material.Surface]uint32{}
	for _, shape := range tables.Shapes {
		for _, quad := range shape.Quads {
			for _, value := range quad.Positions {
				add3(value)
			}
			add3(quad.Normal)
			add3(quad.ShadeNormal)
			for _, value := range quad.UV {
				add2(value)
			}
			if _, ok := surfaceIDs[quad.Surface]; !ok {
				surfaceIDs[quad.Surface] = uint32(len(surfaces))
				surfaces = append(surfaces, quad.Surface)
			}
		}
	}
	buffer := bufio.NewWriter(w)
	writer := tableWriter{w: buffer}
	writer.write(tableHeader{
		Magic:      [4]byte{'N', 'V', 'G', 'T'},
		Version:    tableVersion,
		BlockWidth: blockWidth[B](),
		Indexes:    uint32(len(tables.Index)),
		Shapes:     uint32(len(tables.Shapes)),
		FullHeight: uint32(len(tables.FullHeight)),
		Surfaces:   uint32(len(surfaces)),
		Vec3s:      uint32(len(vec3s)),
		Vec2s:      uint32(len(vec2s)),
	})
	for _, surface := range surfaces {
		writer.text(surface.Texture)
		writer.text(string(surface.Mode))
		writer.write(surface.Region)
		writer.write(surface.DoubleSided)
		writer.write(surface.Unlit)
		writer.write(surface.Opacity)
		writer.write(uint32(surface.Frames))
		writer.write(uint32(surface.FrameTime))
	}
	writer.write(vec3s)
	writer.write(vec2s)
	// 排序使同一张表的编码稳定，不依赖 map 遍历顺序。
	for _, id := range slices.Sorted(maps.Keys(tables.Index)) {
		if blockWidth[B]() == 4 {
			writer.write(uint32(id))
		} else {
			writer.write(uint64(id))
		}
		writer.write(uint32(len(tables.Index[id])))
		writer.write(tables.Index[id])
	}
	for _, shape := range tables.Shapes {
		writer.write(shape.CullGroup)
		writer.write(uint32(len(shape.Quads)))
		for _, quad := range shape.Quads {
			wire := wireQuad{
				Normal:      vec3IDs[vec3Key(quad.Normal)],
				ShadeNormal: vec3IDs[vec3Key(quad.ShadeNormal)],
				Color:       quad.Color,
				Surface:     surfaceIDs[quad.Surface],
				CullFace:    quad.CullFace,
			}
			for i := range quad.Positions {
				wire.Positions[i] = vec3IDs[vec3Key(quad.Positions[i])]
			}
			for i := range quad.UV {
				wire.UV[i] = vec2IDs[vec2Key(quad.UV[i])]
			}
			writer.write(wire)
		}
		for _, boundary := range shape.Boundary {
			writer.write(uint32(len(boundary)))
			for _, rect := range boundary {
				writer.write(wireBoundary{Quad: uint32(rect.Quad), Min: rect.Min, Max: rect.Max})
			}
		}
	}
	for _, id := range slices.Sorted(maps.Keys(tables.FullHeight)) {
		writer.write(id)
		writer.write(tables.FullHeight[id])
	}
	if writer.err != nil {
		return writer.err
	}
	return buffer.Flush()
}

// [Contract] 1) 校验魔数/版本/BlockWidth 与全部条目上限防 OOM; 2) 严格校验词典引用下标防止损坏文件 panic; 3) 布局须与 FORMAT.md 同步。
func DecodeTables[B BlockID](r io.Reader) (*Tables[B], error) {
	reader := tableReader{r: r}
	var header tableHeader
	reader.read(&header)
	if reader.err != nil {
		return nil, reader.err
	}
	if string(header.Magic[:]) != tableMagic {
		return nil, fmt.Errorf("invalid NVGT magic")
	}
	if header.Version != tableVersion {
		return nil, fmt.Errorf("unsupported NVGT version %d", header.Version)
	}
	if header.BlockWidth != blockWidth[B]() {
		return nil, fmt.Errorf("NVGT block ID width %d does not match requested width %d", header.BlockWidth, blockWidth[B]())
	}
	for _, field := range []struct {
		name  string
		count uint32
	}{
		{"surfaces", header.Surfaces},
		{"vec3s", header.Vec3s},
		{"vec2s", header.Vec2s},
		{"indexes", header.Indexes},
		{"shapes", header.Shapes},
		{"fullHeight", header.FullHeight},
	} {
		if field.count > maxTableCount {
			return nil, fmt.Errorf("NVGT %s count %d exceeds limit %d", field.name, field.count, maxTableCount)
		}
	}
	surfaces := make([]material.Surface, 0, min(header.Surfaces, initialMapHint))
	for range header.Surfaces {
		var surface material.Surface
		surface.Texture = reader.text()
		surface.Mode = material.Mode(reader.text())
		reader.read(&surface.Region)
		reader.read(&surface.DoubleSided)
		reader.read(&surface.Unlit)
		reader.read(&surface.Opacity)
		var frames, frameTime uint32
		reader.read(&frames)
		reader.read(&frameTime)
		if reader.err != nil {
			return nil, reader.err
		}
		surface.Frames = int(frames)
		surface.FrameTime = int(frameTime)
		surfaces = append(surfaces, surface)
	}
	vec3s := make([]Vec3, 0, min(header.Vec3s, initialMapHint))
	for range header.Vec3s {
		var v Vec3
		reader.read(&v)
		if reader.err != nil {
			return nil, reader.err
		}
		vec3s = append(vec3s, v)
	}
	vec2s := make([]Vec2, 0, min(header.Vec2s, initialMapHint))
	for range header.Vec2s {
		var v Vec2
		reader.read(&v)
		if reader.err != nil {
			return nil, reader.err
		}
		vec2s = append(vec2s, v)
	}
	tables := &Tables[B]{
		Index:      make(map[B][]ModelID, min(header.Indexes, initialMapHint)),
		Shapes:     make([]Shape, 0, min(header.Shapes, initialMapHint)),
		FullHeight: make(map[ModelID]ModelID, min(header.FullHeight, initialMapHint)),
	}
	for range header.Indexes {
		var id B
		if header.BlockWidth == 4 {
			var value uint32
			reader.read(&value)
			id = B(value)
		} else {
			var value uint64
			reader.read(&value)
			id = B(value)
		}
		n := reader.boundedCount("index models", maxPerItemCount)
		if reader.err != nil {
			return nil, reader.err
		}
		ids := make([]ModelID, n)
		reader.read(ids)
		if reader.err != nil {
			return nil, reader.err
		}
		tables.Index[id] = ids
	}
	for range header.Shapes {
		var shape Shape
		reader.read(&shape.CullGroup)
		quadCount := reader.boundedCount("shape quads", maxPerItemCount)
		if reader.err != nil {
			return nil, reader.err
		}
		shape.Quads = make([]Quad, quadCount)
		for j := range shape.Quads {
			var quad wireQuad
			reader.read(&quad)
			if reader.err != nil {
				return nil, reader.err
			}
			if int(quad.Normal) >= len(vec3s) || int(quad.ShadeNormal) >= len(vec3s) {
				return nil, fmt.Errorf("NVGT quad normal index out of range")
			}
			if int(quad.Surface) >= len(surfaces) {
				return nil, fmt.Errorf("NVGT quad surface index %d out of range (%d)", quad.Surface, len(surfaces))
			}
			decoded := Quad{
				Normal:      vec3s[quad.Normal],
				ShadeNormal: vec3s[quad.ShadeNormal],
				Color:       quad.Color,
				Surface:     surfaces[quad.Surface],
				CullFace:    quad.CullFace,
			}
			for k, id := range quad.Positions {
				if int(id) >= len(vec3s) {
					return nil, fmt.Errorf("NVGT quad position index %d out of range (%d)", id, len(vec3s))
				}
				decoded.Positions[k] = vec3s[id]
			}
			for k, id := range quad.UV {
				if int(id) >= len(vec2s) {
					return nil, fmt.Errorf("NVGT quad UV index %d out of range (%d)", id, len(vec2s))
				}
				decoded.UV[k] = vec2s[id]
			}
			shape.Quads[j] = decoded
		}
		for side := range shape.Boundary {
			rectCount := reader.boundedCount("boundary rects", maxPerItemCount)
			if reader.err != nil {
				return nil, reader.err
			}
			boundary := make([]BoundaryRect, rectCount)
			for j := range boundary {
				var rect wireBoundary
				reader.read(&rect)
				if reader.err != nil {
					return nil, reader.err
				}
				if int(rect.Quad) >= len(shape.Quads) {
					return nil, fmt.Errorf("NVGT boundary quad index %d out of range (%d)", rect.Quad, len(shape.Quads))
				}
				boundary[j] = BoundaryRect{Quad: int(rect.Quad), Min: rect.Min, Max: rect.Max}
			}
			shape.Boundary[side] = boundary
		}
		tables.Shapes = append(tables.Shapes, shape)
	}
	for range header.FullHeight {
		var id, full ModelID
		reader.read(&id)
		reader.read(&full)
		if reader.err != nil {
			return nil, reader.err
		}
		tables.FullHeight[id] = full
	}
	if reader.err != nil {
		return nil, reader.err
	}
	return tables, nil
}

type tableWriter struct {
	w   io.Writer
	err error
}

func (writer *tableWriter) write(value any) {
	// 只保留首个 I/O 错误，字段布局不被重复错误分支打断。
	if writer.err == nil {
		writer.err = binary.Write(writer.w, binary.LittleEndian, value)
	}
}

func (writer *tableWriter) text(value string) {
	writer.write(uint32(len(value)))
	if writer.err == nil {
		_, writer.err = io.WriteString(writer.w, value)
	}
}

type tableReader struct {
	r   io.Reader
	err error
}

func (reader *tableReader) read(value any) {
	if reader.err == nil {
		reader.err = binary.Read(reader.r, binary.LittleEndian, value)
	}
}

func (reader *tableReader) boundedCount(label string, limit uint32) uint32 {
	var count uint32
	reader.read(&count)
	if reader.err == nil && count > limit {
		reader.err = fmt.Errorf("NVGT %s count %d exceeds limit %d", label, count, limit)
		return 0
	}
	return count
}

func (reader *tableReader) text() string {
	length := reader.boundedCount("text length", maxTextBytes)
	if reader.err != nil {
		return ""
	}
	data := make([]byte, length)
	_, reader.err = io.ReadFull(reader.r, data)
	return string(data)
}

func vec3Key(value Vec3) [3]uint64 {
	// 按位去重保留负零等原始浮点表示。
	return [3]uint64{math.Float64bits(value[0]), math.Float64bits(value[1]), math.Float64bits(value[2])}
}

func vec2Key(value Vec2) [2]uint64 {
	return [2]uint64{math.Float64bits(value[0]), math.Float64bits(value[1])}
}
