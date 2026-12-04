import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadItemAtlasIndex, lookupItemIcon } from "../src/index.ts";

const fallback = { x: 0, y: 0, w: 16, h: 16 };
const stone = { x: 48, y: 16, w: 16, h: 16 };
const index = { version: 1, width: 64, height: 32, fallback, items: {
  "minecraft:stone": stone, "example:dynamic": fallback,
} };
const url = (value) => "data:application/json," + encodeURIComponent(JSON.stringify(value));

test("Canvas rectangles and top-left UVs use the correct axis on a rectangular sheet", async () => {
  const loaded = await loadItemAtlasIndex(url(index));
  assert.deepEqual(lookupItemIcon(loaded, "minecraft:stone"), {
    ...stone, u: 0.75, v: 0.5, su: 0.25, sv: 0.5,
  });
  for (const id of ["example:dynamic", "missing:stone", "toString"]) {
    assert.deepEqual(lookupItemIcon(loaded, id), { ...fallback, u: 0, v: 0, su: 0.25, sv: 0.5 });
  }
});

test("loading rejects incompatible indexes and rectangles outside the sheet", async () => {
  for (const invalid of [
    { ...index, version: 2 }, { ...index, height: 0 }, { ...index, items: [] },
    { ...index, fallback: null }, { ...index, items: { "test:bad": { ...stone, x: 49 } } },
  ]) {
    await assert.rejects(loadItemAtlasIndex(url(invalid)), /Invalid item atlas/);
  }
});

test("lookup works on the index emitted by the Java asset pipeline", {
  skip: !process.env.R2_GENERATED || !existsSync(join(process.env.R2_GENERATED, "java-assets")),
}, async () => {
  const dir = join(process.env.R2_GENERATED, "java-assets");
  const index = await loadItemAtlasIndex(url(JSON.parse(readFileSync(join(dir, "items-atlas.json")))));
  const image = readFileSync(join(dir, "items-atlas.png"));
  assert.equal(image.readUInt32BE(16), index.width);
  assert.equal(image.readUInt32BE(20), index.height);
  for (const id of ["minecraft:stone", "minecraft:diamond_sword"]) {
    const icon = lookupItemIcon(index, id);
    assert.notDeepEqual(icon, lookupItemIcon(index, "missing:item"));
  }
});
