import { openMaterialPack } from "neomega-r2-materials";

const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
export const defaultResources = () => openMaterialPack(bytes(DEFAULT_PACK));
export const loadDefaultRecipe = async () => bytes(MATERIAL_RECIPE);
