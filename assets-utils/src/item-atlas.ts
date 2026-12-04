/** Pixel coordinates measured from the top-left corner of items-atlas.png. */
export interface ItemIconRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ItemAtlasIndex {
  version: 1;
  width: number;
  height: number;
  fallback: ItemIconRect;
  items: Record<string, ItemIconRect>;
}

function validRect(rect: ItemIconRect | null, width: number, height: number): boolean {
  return !!rect && [rect.x, rect.y, rect.w, rect.h].every(Number.isSafeInteger)
    && rect.x >= 0 && rect.y >= 0 && rect.w > 0 && rect.h > 0
    && rect.x + rect.w <= width && rect.y + rect.h <= height;
}

/** Load the JSON index. Its companion image is items-atlas.png in the same directory. */
export async function loadItemAtlasIndex(url: string | URL): Promise<ItemAtlasIndex> {
  const response = await fetch(url);
  if (!response.ok) throw Error(`Item atlas ${url}: HTTP ${response.status}`);
  const index = await response.json() as ItemAtlasIndex;
  if (index?.version !== 1 || !Number.isSafeInteger(index.width) || !Number.isSafeInteger(index.height)
    || !validRect(index.fallback, index.width, index.height)
    || !index.items || typeof index.items !== "object" || Array.isArray(index.items)
    || !Object.values(index.items).every(rect => validRect(rect, index.width, index.height))) {
    throw Error(`Invalid item atlas index: ${url}`);
  }
  return index;
}

/** Return a Canvas source rectangle and its normalized UV origin and extent. */
export function lookupItemIcon(index: ItemAtlasIndex, id: string) {
  const rect = Object.hasOwn(index.items, id) ? index.items[id] : index.fallback;
  return {
    ...rect, u: rect.x / index.width, v: rect.y / index.height,
    su: rect.w / index.width, sv: rect.h / index.height,
  };
}
