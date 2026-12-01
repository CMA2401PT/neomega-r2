import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { cameraBasis, cameraRay } from "../src/render/camera.ts";
import { exportPanorama, panoramaSize } from "../extra-utils/large-view/index.ts";

// 用射线与参考面的交点生成颜色，贯穿规划、窗口移动、逐行拼接和压缩，逐像素与整张正交图比较。
test("旋转地图的多块 PNG 和整张投影一致，包括重叠、负区块和非整块边缘", async () => {
  const planeY = 36, camera = { position: [0, 800, 0], yaw: 0.48, pitch: -1, ortho: 240 };
  const bounds = { x1: -19, z1: -11, x2: 14, z2: 9 }, pixelsPerBlock = 1.1;
  const { width, height } = panoramaSize(camera, bounds, pixelsPerBlock);
  assert.deepEqual(panoramaSize(camera, { x1: 14, z1: 9, x2: -19, z2: -11 }, pixelsPerBlock), { width, height });
  const { forward } = cameraBasis(camera);
  const target = [(bounds.x1 + bounds.x2 + 1) * 8, planeY, (bounds.z1 + bounds.z2 + 1) * 8];
  const full = { ...camera, ortho: height / pixelsPerBlock,
    position: target.map((v, i) => v - forward[i] * (planeY - camera.position[1]) / forward[1]) };
  function colorAt(cam, w, h, x, y) {
    const { origin, direction } = cameraRay(cam, { width: w, height: h, x, y });
    const t = (planeY - origin[1]) / direction[1];
    return [Math.floor(origin[0] + direction[0] * t) & 255, Math.floor(origin[2] + direction[2] * t) & 255, 74, 255];
  }
  let ready = false, tileCamera, count = 0;
  const renderer = { maxTextureSize: 8192, cancelAccumulation() {}, async compile() {},
    async render(view, { width, height }) {
      assert.ok(ready);
      tileCamera = view;
      this.frame = { width, height };
      ready = false;
      return true;
    } };
  const png = await exportPanorama({ renderer, gpu: { origin: [0, -64, 0], size: [512, 512, 512] },
    focus(_, { nearRadius, nearPosition }) { assert.equal(nearRadius, 2); assert.deepEqual(nearPosition, target); ready = false; }, async waitUntilReady() { ready = true; } },
    { camera, planeY, bounds, pixelsPerBlock, farRadius: 16, nearRadius: 2, nearPosition: target, tier: "basic", lighting: {},
      supersample: 1, samples: 1, outputScale: 1, signal: new AbortController().signal,
      async readFrame({ width, height }) {
        const rgba = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
          rgba.set(colorAt(tileCamera, width, height, x, y), 4 * (y * width + x));
        return rgba;
      },
      progress(done) { count = done; },
    });
  assert.ok(count > 1);
  const data = Buffer.from(await png.arrayBuffer()), deflated = [];
  assert.equal(data.readUInt32BE(16), width);
  assert.equal(data.readUInt32BE(20), height);
  for (let i = 8; i < data.length;) {
    const n = data.readUInt32BE(i);
    if (data.toString("ascii", i + 4, i + 8) === "IDAT") deflated.push(data.subarray(i + 8, i + 8 + n));
    i += n + 12;
  }
  const actual = inflateSync(Buffer.concat(deflated)), expected = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
    expected.set(colorAt(full, width, height, x, y), y * (width * 4 + 1) + 1 + 4 * x);
  assert.ok(actual.equals(expected));
});
