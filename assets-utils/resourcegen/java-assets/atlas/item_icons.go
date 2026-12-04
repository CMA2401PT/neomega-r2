// SPDX-License-Identifier: MIT
package atlas

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	model "neomega-view-utils/r2assets/geometry/java_block_model"
	"neomega-view-utils/r2assets/resourcegen/java-assets/asset"
	"neomega-view-utils/r2assets/resourcegen/java-assets/extract"
	"neomega-view-utils/r2assets/resourcegen/java-assets/utils/jsonfile"
)

// ItemRect is a top-left-origin rectangle in PNG pixels.
type ItemRect struct {
	X int `json:"x"`
	Y int `json:"y"`
	W int `json:"w"`
	H int `json:"h"`
}

type ItemAtlasIndex struct {
	Version  int                           `json:"version"`
	Width    int                           `json:"width"`
	Height   int                           `json:"height"`
	Fallback ItemRect                      `json:"fallback"`
	Items    map[model.ResourceID]ItemRect `json:"items"`
}

// ItemAtlas pairs the browser index with the exact pixels it describes.
type ItemAtlas struct {
	Index ItemAtlasIndex
	Image *image.NRGBA
}

func (a *ItemAtlas) Write(dir string) error {
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, a.Image); err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "items-atlas.png"), encoded.Bytes(), 0644); err != nil {
		return err
	}
	return jsonfile.Write(filepath.Join(dir, "items-atlas.json"), a.Index)
}

func readPackJSON(pack fs.FS, path string, value any) error {
	data, err := fs.ReadFile(pack, path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, value); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

// GenerateItemAtlas reads a Java pack containing assets/ (e.g. os.DirFS or zip.Reader).
// An item uses its GUI model's flat layers, or the particle texture for a block.
// Missing art and dynamic models share one checkerboard tile.
func GenerateItemAtlas(ctx context.Context, pack fs.FS) (*ItemAtlas, error) {
	snapshot := asset.NewSnapshot("")
	models := model.Models{}
	err := fs.WalkDir(pack, "assets", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		category, id, ok := extract.Classify(path)
		if !ok {
			return nil
		}
		file := asset.File{Path: path}
		switch category {
		case "models":
			var m model.Model
			if err := readPackJSON(pack, path, &m); err != nil {
				return err
			}
			models[id] = m
		case "items":
			snapshot.Items[id] = file
		case "textures":
			snapshot.Textures[id] = file
		case "textureMetadata":
			snapshot.TextureMetadata[id] = file
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return buildItemAtlas(ctx, pack, snapshot, models)
}

// Modern packs declare item IDs explicitly. Older packs use models/item; a
// textures-only namespace uses filename IDs with item/ taking priority over block/.
func iconSources(snapshot *asset.Snapshot, models model.Models) (map[model.ResourceID]itemReference, map[model.ResourceID]model.ResourceID) {
	declared := map[string]bool{}
	for id := range snapshot.Items {
		declared[id.Namespace()] = true
	}
	refs := map[model.ResourceID]itemReference{}
	for id := range models {
		if name, ok := strings.CutPrefix(id.Path(), "item/"); ok && !declared[id.Namespace()] {
			refs[model.ResourceID(id.Namespace()+":"+name)] = itemReference{ID: id}
		}
	}
	for id := range refs {
		declared[id.Namespace()] = true
	}
	sprites := map[model.ResourceID]model.ResourceID{}
	for id := range snapshot.Textures {
		dir, name, _ := strings.Cut(id.Path(), "/")
		if declared[id.Namespace()] || name == "" || (dir != "item" && dir != "block") {
			continue
		}
		item := model.ResourceID(id.Namespace() + ":" + name)
		if sprites[item] == "" || dir == "item" {
			sprites[item] = id
		}
	}
	return refs, sprites
}

func buildItemAtlas(ctx context.Context, pack fs.FS, snapshot *asset.Snapshot, models model.Models) (*ItemAtlas, error) {
	refs, sprites := iconSources(snapshot, models)
	icons := map[model.ResourceID]*image.NRGBA{}
	for id, file := range snapshot.Items {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var definition struct {
			Model staticItemModel `json:"model"`
		}
		if err := readPackJSON(pack, file.Path, &definition); err != nil {
			return nil, err
		}
		ref, err := staticItemReference(&definition.Model, "gui")
		if errors.Is(err, errDynamicItem) {
			icons[id] = nil
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("item %s: %w", id, err)
		}
		refs[id] = ref
	}
	resolver := model.NewResolver(models)
	for id, ref := range refs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		icon, err := modelIcon(pack, snapshot, resolver, ref)
		if err != nil {
			return nil, fmt.Errorf("item %s: %w", id, err)
		}
		icons[id] = icon
	}
	for id, texture := range sprites {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		tile, err := iconTexture(pack, snapshot, texture)
		if err != nil {
			return nil, err
		}
		icons[id] = tile
	}
	return packIcons(icons)
}

func modelIcon(pack fs.FS, snapshot *asset.Snapshot, resolver *model.Resolver, ref itemReference) (*image.NRGBA, error) {
	m, err := resolver.Resolve(ref.ID)
	if err != nil {
		// Partial packs can omit an ancestor needed to resolve the model.
		return nil, nil
	}
	var icon *image.NRGBA
	for _, layer := range iconLayers(m) {
		texture, _, err := m.Texture(layer.texture)
		if err != nil {
			return nil, nil
		}
		tile, err := iconTexture(pack, snapshot, texture)
		if err != nil || tile == nil {
			return nil, err
		}
		if layer.tint >= 0 && layer.tint < len(ref.Tints) {
			tintIcon(tile, ref.Tints[layer.tint])
		}
		if icon == nil {
			icon = tile
		} else {
			draw.Draw(icon, icon.Bounds(), tile, image.Point{}, draw.Over)
		}
	}
	return icon, nil
}

type iconLayer struct {
	texture model.TextureRef
	tint    int
}

func iconLayers(m *model.Resolved) []iconLayer {
	var layers []iconLayer
	for i := 0; i < 5; i++ {
		slot := fmt.Sprintf("layer%d", i)
		if _, ok := m.Textures[slot]; !ok {
			break
		}
		layers = append(layers, iconLayer{model.TextureRef("#" + slot), i})
	}
	if len(layers) != 0 {
		return layers
	}
	if _, ok := m.Textures["particle"]; ok {
		return []iconLayer{{"#particle", -1}}
	}
	// Custom block models can omit the particle slot. Pick one real face in
	// a fixed order so map iteration never changes the representative texture.
	for _, element := range m.Elements {
		for _, side := range []model.Direction{"up", "north", "south", "east", "west", "down"} {
			if face, ok := element.Faces[side]; ok {
				tint := -1
				if face.TintIndex != nil {
					tint = *face.TintIndex
				}
				return []iconLayer{{face.Texture, tint}}
			}
		}
	}
	return nil
}

const iconSize = 16

func iconTexture(pack fs.FS, snapshot *asset.Snapshot, id model.ResourceID) (*image.NRGBA, error) {
	file, ok := snapshot.Textures[id]
	if !ok {
		return nil, nil
	}
	f, err := pack.Open(file.Path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, err := png.Decode(f)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", file.Path, err)
	}
	var meta asset.TextureMetadata
	if info, ok := snapshot.TextureMetadata[id]; ok {
		if err := readPackJSON(pack, info.Path, &meta); err != nil {
			return nil, err
		}
	}
	rect, err := FirstFrame(img, meta)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", id, err)
	}
	return renderTexture(img, rect, iconSize, iconSize), nil
}

func tintIcon(tile *image.NRGBA, rgb uint32) {
	for i := 0; i < len(tile.Pix); i += 4 {
		for c, shift := range []uint{16, 8, 0} {
			tile.Pix[i+c] = uint8(uint32(tile.Pix[i+c]) * ((rgb >> shift) & 255) / 255)
		}
	}
}

func packIcons(icons map[model.ResourceID]*image.NRGBA) (*ItemAtlas, error) {
	// The empty packing name sorts first and cannot collide with an item ID.
	rects := []rectangle{{width: iconSize, height: iconSize}}
	for id, icon := range icons {
		if icon != nil {
			rects = append(rects, rectangle{name: string(id), width: iconSize, height: iconSize})
		}
	}
	packed, size, err := pack(rects, iconSize)
	if err != nil {
		return nil, err
	}
	canvas := image.NewNRGBA(image.Rectangle{Max: size})
	index := ItemAtlasIndex{Version: 1, Width: size.X, Height: size.Y, Items: map[model.ResourceID]ItemRect{}}
	for _, r := range packed {
		rect := ItemRect{r.position.X, r.position.Y, iconSize, iconSize}
		if r.name == "" {
			index.Fallback = rect
			for y := 0; y < iconSize; y++ {
				for x := 0; x < iconSize; x++ {
					c := color.NRGBA{A: 255}
					if (x/8+y/8)%2 == 0 {
						c.R, c.B = 255, 255
					}
					canvas.SetNRGBA(rect.X+x, rect.Y+y, c)
				}
			}
			continue
		}
		id := model.ResourceID(r.name)
		index.Items[id] = rect
		draw.Draw(canvas, image.Rect(rect.X, rect.Y, rect.X+rect.W, rect.Y+rect.H), icons[id], image.Point{}, draw.Src)
	}
	for id, icon := range icons {
		if icon == nil {
			index.Items[id] = index.Fallback
		}
	}
	return &ItemAtlas{Index: index, Image: canvas}, nil
}
