// Package item_render 用调用方提供的目录查询物品的静态展示几何。
package item_render

import (
	"fmt"

	"neomega-view-utils/r2assets/geometry"
	"slices"
)

// Catalog 与公共图集配套交付；Items 使用物品 ID，Models 使用直接引用的模型资源 ID。
// 目录只读，Unsupported 保存资源定义无法用静态模型表达的原因。
type Catalog struct {
	Items       map[string]geometry.Mesh
	Models      map[string]geometry.Mesh
	Unsupported map[string]string
}

// Renderer 共享只读目录，不持有世界、实体或 NBT。
type Renderer struct{ catalog *Catalog }

func New(catalog *Catalog) *Renderer {
	// 调用者在 Renderer 生命周期内保持目录不变。
	return &Renderer{catalog: catalog}
}

func (r *Renderer) Render(id string) (geometry.Mesh, error) {
	if r == nil || r.catalog == nil {
		return geometry.Mesh{}, fmt.Errorf("item renderer catalog is nil")
	}
	// 返回以展示中心为原点、已应用 fixed 变换的副本，调用者可以自由摆放。
	mesh, ok := r.catalog.Items[id]
	if !ok {
		if reason, found := r.catalog.Unsupported[id]; found {
			return geometry.Mesh{}, fmt.Errorf("unsupported item %s: %s", id, reason)
		}
		return geometry.Mesh{}, fmt.Errorf("static item %s missing", id)
	}
	return geometry.Mesh{Quads: slices.Clone(mesh.Quads)}, nil
}

// Model 查询直接引用的静态模型资源（如展示框框体模型）。
func (r *Renderer) Model(id string) (geometry.Mesh, error) {
	if r == nil || r.catalog == nil {
		return geometry.Mesh{}, fmt.Errorf("item renderer catalog is nil")
	}
	mesh, ok := r.catalog.Models[id]
	if !ok {
		return geometry.Mesh{}, fmt.Errorf("static model %s missing", id)
	}
	return geometry.Mesh{Quads: slices.Clone(mesh.Quads)}, nil
}
