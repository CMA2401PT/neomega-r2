// 独立发布入口为没有资源服务的宿主提供本次发布所选的材质。
import { mount as mountFrontend } from "neomega-r2-frontend";
import { defaultResources, loadDefaultRecipe } from "./embedded-materials.mjs";

export {
  AIR,
  blockHash,
  encodeRegion,
  MemoryWorld,
  memorySource,
  ObjectRegistry,
} from "neomega-r2-frontend";

export function mount(container, options) {
  return mountFrontend(container, {
    ...options,
    readResource: options.readResource ?? defaultResources(),
    loadRecipe: options.loadRecipe ?? loadDefaultRecipe,
  });
}
