import { cameraBasis, type Camera, type FrameOutput, type LightingOptions, type Tier, type WorldSession } from "neomega-r2-core";
import { encodePNG } from "./png.ts";

/** 两个对角的区块坐标（含端点），在地图的水平参考面上取景。 */
export interface ChunkBounds { x1: number; z1: number; x2: number; z2: number }

export function panoramaSize(camera: Camera, bounds: ChunkBounds, pixelsPerBlock: number) {
  if (!camera.ortho || !(Math.sin(camera.pitch) < -1e-6)) throw Error("全景需要朝下的正交相机");
  if (!Number.isFinite(pixelsPerBlock) || pixelsPerBlock <= 0) throw Error("每格像素数必须大于零");
  if (!Object.values(bounds).every(Number.isSafeInteger)) throw Error("请输入整数区块坐标");
  const { right, up } = cameraBasis(camera);
  const dx = (Math.abs(bounds.x2 - bounds.x1) + 1) * 16;
  const dz = (Math.abs(bounds.z2 - bounds.z1) + 1) * 16;
  const extent = (axis: number[]) => Math.ceil((Math.abs(axis[0]) * dx + Math.abs(axis[2]) * dz) * pixelsPerBlock - 1e-9);
  return { width: Math.max(1, extent(right)), height: Math.max(1, extent(up)) };
}

/** PNG 分带与 GPU 分块的尺寸约束，估算和实际导出使用同一份规划。 */
export function panoramaLayout(width: number, height: number, pixelsPerBlock: number, outputScale: 1 | 2, maxTextureSize: number) {
  const outputWidth = width * outputScale, outputHeight = height * outputScale;
  const stride = outputWidth * 4 + 1; // 每行第一个字节是 PNG 的无过滤标记。
  if (stride > 0x7fffffff || outputHeight > 0x7fffffff) throw Error("所选范围超过 PNG 行缓冲或高度上限");
  const gpuLimit = Math.floor(maxTextureSize / outputScale);
  // 泛光最粗一层每纹素占 128 个采样像素。留重叠区，核心区按公共像素网格裁回。
  const margin = Math.min(256, Math.floor(96 * pixelsPerBlock), Math.floor(gpuLimit / 4));
  const tileWidth = Math.max(1, Math.min(512, Math.floor(256 * pixelsPerBlock), gpuLimit - 2 * margin));
  const tileHeight = Math.min(tileWidth, Math.max(1, Math.floor((32 * 1024 ** 2) / (stride * outputScale))));
  const total = Math.ceil(width / tileWidth) * Math.ceil(height / tileHeight);
  return { outputWidth, outputHeight, stride, margin, tileWidth, tileHeight, total };
}

export interface ExportOptions {
  camera: Camera;
  bounds: ChunkBounds;
  planeY: number;
  pixelsPerBlock: number;
  farRadius: number;
  nearRadius: number;
  nearPosition: number[];
  tier: Tier;
  lighting: LightingOptions;
  supersample: number;
  /** 累积档没有自然终点，各瓦片使用相同的样本数。 */
  samples: number;
  signal: AbortSignal;
  /** 宿主沿用自己的降噪、超分和读回管线。 */
  readFrame(frame: FrameOutput): Promise<Uint8Array>;
  outputScale: 1 | 2;
  progress(done: number, total: number): void;
}

/**
 * [Contract] 1) 调用期间独占 session 窗口与 renderer 绘制; 2) margin 与 film.ts 泛光最粗 mip(128px) 对齐;
 * 3) 所有异常/取消路径在 finally 中销毁 capture。
 */
export async function exportPanorama(session: WorldSession, options: ExportOptions): Promise<Blob> {
  const { bounds, camera, planeY, pixelsPerBlock, tier, signal, outputScale } = options;
  const { width, height } = panoramaSize(camera, bounds, pixelsPerBlock);
  const { outputWidth, outputHeight, stride, margin, tileWidth, tileHeight, total } =
    panoramaLayout(width, height, pixelsPerBlock, outputScale, session.renderer.maxTextureSize);
  const renderer = session.renderer;
  const { right, up, forward } = cameraBasis(camera);
  // 将相机的上轴沿主射线投到参考面，得到每世界单位的水平位移。
  const groundUp = up.map((v, i) => v - forward[i] * up[1] / forward[1]);
  const center = [(bounds.x1 + bounds.x2 + 1) * 8, planeY, (bounds.z1 + bounds.z2 + 1) * 8];
  const eyeTravel = (camera.position[1] - planeY) / -forward[1];
  signal.throwIfAborted();
  renderer.cancelAccumulation();
  await renderer.frameDone;
  await renderer.compile(tier);
  const sampleCount = tier === "accumulation" ? Math.max(1, options.samples) : options.supersample ** 2;
  if (!Number.isSafeInteger(sampleCount) || !(options.supersample >= 1 && Number.isInteger(options.supersample)))
    throw Error("采样数量必须为正整数");
  let done = 0;
  options.progress(done, total);

  async function renderTile(view: Camera, width: number, height: number) {
    const draw = { ...options.lighting, width, height, objects: false };
    if (tier !== "accumulation" && options.supersample === 1) {
      const rendered = await renderer.render(view, { ...draw, tier, synchronize: true });
      if (!rendered || !renderer.frame) throw Error("全景瓦片未完成渲染");
      return options.readFrame(renderer.frame);
    }
    const capture = renderer.createCapture(view, { ...draw, tier, supersample: options.supersample, bounces: 1 });
    try {
      while (capture.samples < sampleCount) {
        signal.throwIfAborted();
        capture.step();
        await renderer.device.queue.onSubmittedWorkDone();
        // 让取消按钮、设备错误及 capture 的完成通知在下一次提交前得到处理。
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      if (!capture.frame) throw Error("全景瓦片未产出有效帧");
      return await options.readFrame(capture.frame);
    } finally {
      capture.dispose();
    }
  }

  async function* bands() {
    for (let y = 0; y < height; y += tileHeight) {
      const h = Math.min(tileHeight, height - y);
      const band = new Uint8Array(stride * h * outputScale);
      // 行尾直接进入下一行的相邻窗口；仍写到 band 中原本的 x 坐标。
      const columns = Math.ceil(width / tileWidth);
      const reverse = (y / tileHeight) % 2 === 1;
      for (let column = 0; column < columns; column++) {
        const x = (reverse ? columns - 1 - column : column) * tileWidth;
        signal.throwIfAborted();
        const w = Math.min(tileWidth, width - x);
        // 统一以整图像素为原点。对齐多级泛光纹理的网格，也处理末行、末列的不整块。
        const align = Math.max(1, Math.min(128, 2 ** Math.floor(Math.log2(Math.max(1, margin)))));
        const left = Math.max(0, Math.floor((x - margin) / align) * align);
        const top = Math.max(0, Math.floor((y - margin) / align) * align);
        const endX = Math.min(width, Math.ceil((x + w + margin) / align) * align);
        const endY = Math.min(height, Math.ceil((y + h + margin) / align) * align);
        const rw = endX - left, rh = endY - top;
        const dx = (left + rw / 2 - width / 2) / pixelsPerBlock;
        const dy = (height / 2 - top - rh / 2) / pixelsPerBlock;
        const target = center.map((v, i) => v + dx * right[i] + dy * groundUp[i]);
        const view = { ...camera, ortho: rh / pixelsPerBlock, position: target.map((v, i) => v - forward[i] * eyeTravel) };
        // 倾斜视角的足迹从世界底部一直延伸到顶部。窗口以中间高度的交点为中心，
        // 再计入 128 格目录对齐误差与设置中的远景余量，供画面外的阴影与反射查询。
        const lowY = session.gpu.origin[1], worldHeight = session.gpu.size[1];
        const focus = target.map((v, i) => v + forward[i] * (lowY + worldHeight / 2 - planeY) / forward[1]);
        const radius = Math.max(...[0, 2].map(i =>
          (rw * Math.abs(right[i]) + rh * Math.abs(groundUp[i])) / (2 * pixelsPerBlock)
          + Math.abs(forward[i] / forward[1]) * worldHeight / 2
          + Math.abs(focus[i] - Math.round(focus[i] / 128) * 128)));
        const farRadius = Math.max(options.farRadius, Math.ceil(radius / 16) + 8);
        if (farRadius > 128) throw Error("单块画面的世界范围超过 R2 窗口，请提高每格像素数");
        session.focus(focus, { farRadius, nearRadius: options.nearRadius, nearPosition: options.nearPosition });
        await session.waitUntilReady({ objects: false, signal });
        const rgba = await renderTile(view, rw, rh);
        signal.throwIfAborted();
        const pitch = rw * outputScale * 4;
        if (rgba.length !== pitch * rh * outputScale) throw Error("瓦片读回尺寸不符");
        for (let row = 0; row < h * outputScale; row++) {
          const start = (row + (y - top) * outputScale) * pitch + (x - left) * outputScale * 4;
          band.set(rgba.subarray(start, start + w * outputScale * 4), row * stride + 1 + x * outputScale * 4);
        }
        options.progress(++done, total);
      }
      yield band;
    }
  }
  return encodePNG(outputWidth, outputHeight, bands());
}
