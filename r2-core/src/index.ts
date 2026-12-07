// R2 渲染核心的公开正门：仅显式导出对外契约与工具，避免内部 Worker/管线类型泄漏。
export {
  createRenderer,
  type Renderer,
  type CaptureSession,
  type RendererOptions,
  type LightingOptions,
  type RenderOptions,
  type CaptureOptions,
  type Tier,
  type PreviewTier,
} from "./render/renderer.ts";
export { loadTextureSet, type TextureSet, type TextureInfo } from "./render/textures.ts";
export { cameraBasis, cameraRay, cameraSpan, PERSPECTIVE_SPAN } from "./render/camera.ts";
export { ObjectRegistry } from "./objects/registry.ts";
export { regionKey, hashSections, decodeRegion, modelOf, unpack } from "./scene/prepare.ts";
export { inNearRange } from "./scene/codec.ts";
export {
  WorldSession,
  type DataSource,
  type WorldSink,
  type WantChange,
  type RegionCoord,
  type ObjectWant,
  type Focus,
  type SessionOptions,
  type SessionStats,
} from "./session/session.ts";
export { terrainCacheDefaultsMiB } from "./session/byte-cache.ts";
export { blockHash, AIR } from "./source/hash.ts";
export { MemoryWorld, memorySource, encodeRegion, type SectionBlocks } from "./source/memory.ts";
export type {
  Camera,
  Catalog,
  FrameOutput,
  MeshRecipe,
  Model,
  ObjectDescriptor,
  ObjectFactory,
  ObjectPart,
  ObjectPose,
  ObjectRecipe,
  ObjectTexture,
  PickResult,
  PreparedR2Region,
  RegionStatistics,
  RenderRecipe,
  SourceR2Region,
  SourceSubchunk,
  TriangleMesh,
  Vec3,
} from "./contracts.ts";
