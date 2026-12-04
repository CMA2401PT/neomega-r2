package atlas

import (
	"archive/zip"
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	model "neomega-view-utils/r2assets/geometry/java_block_model"
)

func sprite(t *testing.T, colors ...color.NRGBA) *fstest.MapFile {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 1, len(colors)))
	for y, c := range colors {
		img.SetNRGBA(0, y, c)
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	return &fstest.MapFile{Data: data.Bytes()}
}

func TestItemAtlasGUIModelsAndFallback(t *testing.T) {
	red := color.NRGBA{R: 255, A: 255}
	blue := color.NRGBA{B: 255, A: 255}
	file := func(s string) *fstest.MapFile { return &fstest.MapFile{Data: []byte(s)} }
	pack := fstest.MapFS{
		"assets/minecraft/items/diamond_sword.json":   file(`{"model":{"type":"minecraft:select","property":"minecraft:display_context","cases":[{"when":"gui","model":{"type":"minecraft:model","model":"other:blade","tints":[{"type":"minecraft:constant","value":16711680}]}}],"fallback":{"type":"minecraft:special"}}}`),
		"assets/other/models/blade.json":              file(`{"parent":"other:base","textures":{"sprite":"other:item/blade"}}`),
		"assets/other/models/base.json":               file(`{"textures":{"layer0":"#sprite","layer1":"other:item/glint"}}`),
		"assets/other/textures/item/blade.png":        sprite(t, blue, color.NRGBA{255, 255, 255, 255}),
		"assets/other/textures/item/blade.png.mcmeta": file(`{"animation":{"frames":[1,0]}}`),
		"assets/other/textures/item/glint.png":        sprite(t, color.NRGBA{}, blue),
		"assets/minecraft/items/stone.json":           file(`{"model":{"type":"minecraft:model","model":"block/stone"}}`),
		"assets/minecraft/models/block/stone.json":    file(`{"textures":{"particle":"block/stone"}}`),
		"assets/minecraft/textures/block/stone.png":   sprite(t, blue),
		"assets/minecraft/items/clock.json":           file(`{"model":{"type":"minecraft:special"}}`),
		"assets/minecraft/items/missing.json":         file(`{"model":{"type":"minecraft:model","model":"item/absent"}}`),
		"assets/minecraft/items/no_pixels.json":       file(`{"model":{"type":"minecraft:model","model":"item/no_pixels"}}`),
		"assets/minecraft/models/item/no_pixels.json": file(`{"textures":{"layer0":"item/no_pixels"}}`),
	}
	atlas, err := GenerateItemAtlas(context.Background(), pack)
	if err != nil {
		t.Fatal(err)
	}
	idx := atlas.Index
	for _, id := range []model.ResourceID{"minecraft:clock", "minecraft:missing", "minecraft:no_pixels"} {
		if got, ok := idx.Items[id]; !ok || got != idx.Fallback {
			t.Errorf("fallback for %s: %+v", id, got)
		}
	}
	sword, stone := idx.Items["minecraft:diamond_sword"], idx.Items["minecraft:stone"]
	for _, sample := range []struct {
		x, y int
		want color.NRGBA
	}{
		{sword.X, sword.Y, red}, {sword.X, sword.Y + 15, blue}, {stone.X, stone.Y, blue},
		{idx.Fallback.X, idx.Fallback.Y, color.NRGBA{255, 0, 255, 255}},
	} {
		if got := atlas.Image.NRGBAAt(sample.x, sample.y); got != sample.want {
			t.Errorf("pixel (%d,%d): got %v, want %v", sample.x, sample.y, got, sample.want)
		}
	}
}

func TestItemAtlasPackOrderAndPixels(t *testing.T) {
	red, blue := color.NRGBA{R: 255, A: 255}, color.NRGBA{B: 255, A: 255}
	files := fstest.MapFS{
		"assets/a/textures/item/stone.png":        sprite(t, red),
		"assets/a/textures/block/stone.png":       sprite(t, blue),
		"assets/b/textures/block/stone.png":       sprite(t, blue),
		"assets/b/textures/item/nested/blade.png": sprite(t, red),
	}
	names := slices.Sorted(maps.Keys(files))
	var archive bytes.Buffer
	z := zip.NewWriter(&archive)
	for _, name := range slices.Backward(names) {
		entry, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write(files[name].Data); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	reader, err := zip.NewReader(bytes.NewReader(archive.Bytes()), int64(archive.Len()))
	if err != nil {
		t.Fatal(err)
	}

	var first [][]byte
	for _, pack := range []fs.FS{files, reader} {
		atlas, err := GenerateItemAtlas(context.Background(), pack)
		if err != nil {
			t.Fatal(err)
		}
		idx := atlas.Index
		if idx.Width != 32 || idx.Height != 32 || len(idx.Items) != 3 {
			t.Fatalf("unexpected sheet %+v", idx)
		}
		wantRects := map[model.ResourceID]ItemRect{
			"a:stone": {16, 0, 16, 16}, "b:nested/blade": {0, 16, 16, 16}, "b:stone": {16, 16, 16, 16},
		}
		if !maps.Equal(idx.Items, wantRects) {
			t.Fatalf("packing: %+v", idx.Items)
		}
		if atlas.Image.NRGBAAt(16, 0) != red || atlas.Image.NRGBAAt(16, 16) != blue {
			t.Fatal("namespace or item/block precedence lost")
		}
		out := t.TempDir()
		if err := atlas.Write(out); err != nil {
			t.Fatal(err)
		}
		var output [][]byte
		for _, name := range []string{"items-atlas.png", "items-atlas.json"} {
			data, err := os.ReadFile(filepath.Join(out, name))
			if err != nil {
				t.Fatal(err)
			}
			output = append(output, data)
		}
		if first != nil && !slices.EqualFunc(first, output, bytes.Equal) {
			t.Fatal("ZIP changed output bytes")
		}
		first = output
	}
}

func TestItemAtlasEmptyAndInvalidPack(t *testing.T) {
	pack := fstest.MapFS{"assets": {Mode: fs.ModeDir}}
	atlas, err := GenerateItemAtlas(context.Background(), pack)
	if err != nil {
		t.Fatal(err)
	}
	if atlas.Index.Fallback != (ItemRect{0, 0, 16, 16}) || len(atlas.Index.Items) != 0 {
		t.Fatal(atlas.Index)
	}
	pack["assets/test/textures/item/bad.png"] = &fstest.MapFile{Data: []byte("broken")}
	if _, err := GenerateItemAtlas(context.Background(), pack); err == nil || !strings.Contains(err.Error(), "bad.png") {
		t.Fatalf("invalid PNG: %v", err)
	}
}
