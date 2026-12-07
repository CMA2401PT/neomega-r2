import type { ObjectDescriptor, RenderRecipe } from "neomega-r2-core";
import type { Compound } from "../libs/snbt.ts";
import type { MinecraftAssets } from "../contracts.ts";

export interface EntityRenderer {
  appearance(nbt: Compound): Pick<ObjectDescriptor, "data" | "appearanceKey"> | undefined;
  factory(descriptor: ObjectDescriptor, assets: MinecraftAssets): RenderRecipe | Promise<RenderRecipe>;
}
