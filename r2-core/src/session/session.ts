import { ByteCache, terrainCacheDefaultsMiB } from "./byte-cache.ts";
import { computeWindowPlan, isNearRegion, regionDistance } from "./window.ts";
import { createSceneWorker, type SceneWorkerLike } from "./worker-client.ts";
import { computeFragmentReach, REGION_BLOCKS, REGION_MAGIC, regionKey } from "../scene/codec.ts";
import type { ObjectRegistry } from "../objects/registry.ts";
import type { TextureSet } from "../render/textures.ts";
import type { RegionDirectory } from "../render/region-directory.ts";
import type { WorkerRequest, WorkerResponse } from "../scene/worker.ts";
import type {
  DataSource,
  ObjectDescriptor,
  ObjectReference,
  ObjectWant,
  PreparedR2Region,
  RegionCoord,
  WantChange,
  WorldSink,
} from "../contracts.ts";
import type { Renderer } from "../render/renderer.ts";

export type { DataSource, ObjectWant, RegionCoord, WantChange, WorldSink };

/** 会话的观察位置与范围。 */
export interface Focus {
  /** 近景对象的范围，单位区块。 */
  nearRadius: number;
  /** 远景静态方块的半径，以区块计，向上取整至完整区域（8 个区块）。 */
  farRadius: number;
  /** 近景对象跟随的位置；省略时与远景位置相同。地图视角下传主相机位置，收起地图时无需重新加载对象。 */
  nearPosition?: number[];
}

export interface SessionOptions {
  /** 把对象描述变成可绘制配方的工厂表。 */
  registry: ObjectRegistry;
  /** 数据源报告的错误与准备失败；会话继续运行。 */
  onError?: (message: string) => void;
  /** 自定义准备线程的地址。独立 JS 内嵌线程，目录版从 scene/worker.js 加载。 */
  workerURL?: string | URL;
  /** 文件页面可提供已打包的 classic Blob worker。默认使用模块 worker。 */
  workerType?: WorkerType;
  /** 测试注入自定义 Worker 实例，无需 monkey-patch globalThis.Worker。 */
  createWorker?: () => SceneWorkerLike;
}

/** 空间计数以 r2region 为单位；sections 单独统计已发布的子区块（subchunk）。 */
export interface SessionStats {
  /** 可见窗口内的区域数。 */
  wanted: number;
  /** 已显示的区域数。 */
  loaded: number;
  /** 还在等待数据、准备或发布的区域数。 */
  pending: number;
  failed: number;
  /** 当前仍失败的一个区域及原因；移出范围或重新收到数据后自动消失。 */
  failure?: string;
  /** 近景范围内还没显示完的区域数（方块或对象）。 */
  nearPending: number;
  sections: number;
  /** 数据源提交的区域数据累计字节数。 */
  bytes: number;
  /** 区域池已用字节数。 */
  usedBytes: number;
  prepareMS: number;
  uploadMS: number;
  objects: number;
  /** 已显示区域里状态表没有的方块哈希的调色板项数，按空气绘制。 */
  unknownBlocks: number;
}

interface Entry extends RegionCoord {
  key: string;
  visible: boolean;
  near: boolean;
  /** waiting：等数据源提交；storing：交给准备线程保存；stored：可以准备；failed：数据源报错。 */
  state: "waiting" | "storing" | "stored" | "failed";
  /** 最近一次提交给准备线程的编号，用来丢弃过期的回复。 */
  request: number;
  digest?: string;
  publishedKey?: string;
  /** 依赖的来源（自己或邻区）变化时加一；准备结果带着版本，过期的不发布。 */
  version: number;
  prepared: number;
  published: number;
  /** 当前要的近景对象；空串表示不需要。 */
  objectSignature: string;
  objectsLoaded: string;
  objectFailure?: string;
  objectRequest: number;
  failed: string | null;
}

interface TextureChange {
  set: TextureSet;
  versions: Map<string, number>;
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

/** 世界会话：根据观察位置计算需要的区域，向数据源要数据，在后台线程准备，再逐帧发布到 GPU。
 * 宿主每帧调用 focus 与 publish；相机、拍照与界面都由宿主管理。
 */
export class WorldSession {
  readonly renderer: Renderer;
  readonly source: DataSource;
  readonly gpu: RegionDirectory;
  private readonly registry: ObjectRegistry;
  private readonly onError: (message: string) => void;
  private readonly worker: SceneWorkerLike;
  /** 模型最远伸出所在区域的距离，单位区域；窗口外要多保留这么多圈来源区域。 */
  private readonly fragmentRadius: number;
  private entries = new Map<string, Entry>();
  private ready: Array<{ entry: Entry; version: number; result: PreparedR2Region; cacheKey?: string }> = [];
  private preparing: { request: number; entry: Entry; version: number; cacheKey?: string } | null = null;
  private preparedCache = new ByteCache<PreparedR2Region>(terrainCacheDefaultsMiB.prepared * 1024 ** 2);
  private serial = 0;
  private bytes = 0;
  private uploadMS = 0;
  private prepareMS = 0;
  private disposed = false;
  private readonly readiness = new EventTarget();
  private windowWaiters = 0;
  private workerFailure?: string;
  private focusVersion = 0;
  private signature = "";
  private center: number[] | null = null;
  private farCenter: number[] = [0, 0, 0];
  private textureChange: TextureChange | null = null;
  private pendingFocus: { position: number[]; focus: Focus } | null = null;
  /** 对象配方可能要加载图片，各区域的对象依次替换。 */
  private objectQueue: Promise<void> = Promise.resolve();

  setPreparedCacheBudget(bytes: number) {
    this.preparedCache.resize(bytes);
  }

  constructor(renderer: Renderer, source: DataSource, options: SessionOptions) {
    this.renderer = renderer;
    this.source = source;
    this.registry = options.registry;
    this.onError = options.onError ?? ((message) => console.error(message));
    this.fragmentRadius = Math.max(1, Math.ceil(computeFragmentReach(renderer.catalog.models) / REGION_BLOCKS));
    this.gpu = renderer.createWorld();
    this.worker = createSceneWorker(options);
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => this.message(event.data);
    this.worker.onerror = (event) => {
      this.workerFailure = event.message || "区域准备线程已停止";
      this.notifyReadiness();
      this.onError(this.workerFailure);
    };
    this.post({ type: "init", catalog: renderer.catalog, states: renderer.states });
    source.open({
      region: (x, z, data) => this.receiveRegion(x, z, data),
      objects: (x, z, descriptors, complete = true) => {
        const entry = this.entries.get(regionKey(x, z));
        if (!entry?.objectSignature) return;
        const request = ++entry.objectRequest;
        entry.objectsLoaded = "";
        entry.objectFailure = undefined;
        this.objectQueue = this.objectQueue.then(() => {
          if (entry.objectRequest === request && this.entries.get(entry.key) === entry)
            return this.receiveObjects(x, z, descriptors, complete);
          return undefined;
        });
      },
      error: (x, z, error) => this.receiveError(x, z, error),
    });
  }

  private post(message: WorkerRequest, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }
  private get objects() {
    return this.renderer.objects;
  }
  private dirty(entry: Entry): void {
    entry.version++;
    // 邻区变化只使模型过期，不能把读取失败误当成恢复；收到本区数据时才清除错误。
  }
  /** 模型会伸进邻区，来源变化时附近显示中的区域都要重新准备。 */
  private dirtyNeighbors(x: number, z: number): void {
    for (let dz = -this.fragmentRadius; dz <= this.fragmentRadius; dz++)
      for (let dx = -this.fragmentRadius; dx <= this.fragmentRadius; dx++) {
        const entry = this.entries.get(regionKey(x + dx, z + dz));
        if (entry?.visible) this.dirty(entry);
      }
  }
  /** 对象可以跨任意多个区域。只让包围盒覆盖到的可见区域重新收集格子引用。 */
  private dirtyObject = ({ bounds: [low, high], replace, owner }: ObjectReference): void => {
    const { origin, size } = this.gpu;
    const x0 = Math.floor(Math.max(low[0], origin[0]) / REGION_BLOCKS);
    const z0 = Math.floor(Math.max(low[2], origin[2]) / REGION_BLOCKS);
    const x1 = Math.ceil(Math.min(high[0], origin[0] + size[0]) / REGION_BLOCKS);
    const z1 = Math.ceil(Math.min(high[2], origin[2] + size[2]) / REGION_BLOCKS);
    for (let z = z0; z < z1; z++)
      for (let x = x0; x < x1; x++) {
        const entry = this.entries.get(regionKey(x, z));
        if (entry?.visible) this.dirty(entry);
      }
    if (replace) {
      const x = Math.floor(owner[0] / REGION_BLOCKS),
        z = Math.floor(owner[2] / REGION_BLOCKS);
      if (x >= x0 && x < x1 && z >= z0 && z < z1) return;
      const entry = this.entries.get(regionKey(x, z));
      if (entry?.visible) this.dirty(entry);
    }
  };

  /**
   * [Contract] 1) 校验 nearRadius/farRadius 为非负有限数; 2) setTextures 期间缓存最近一次 focus 并在换材质后重放，不静默丢弃;
   * 3) 仅当窗口签名变化时向 DataSource 发送增量 want。
   */
  focus(position: number[], { nearRadius, farRadius, nearPosition = position }: Focus): void {
    if (!Number.isFinite(nearRadius) || nearRadius < 0 || !Number.isFinite(farRadius) || farRadius < 0) {
      throw RangeError("focus 半径必须为非负有限数");
    }
    if (this.disposed) return;
    if (this.textureChange) {
      this.pendingFocus = {
        position: position.slice(),
        focus: { nearRadius, farRadius, nearPosition: nearPosition.slice() },
      };
      return;
    }
    const plan = computeWindowPlan(position, nearPosition, nearRadius, farRadius, this.fragmentRadius);
    if (plan.signature === this.signature) return;
    this.signature = plan.signature;
    this.focusVersion++;
    this.center = plan.center;
    this.farCenter = plan.farCenterChunk;
    this.gpu.setWindow(plan.origin, plan.size);

    const change: WantChange = {
      center: [position[0], position[2]],
      regions: { add: [], remove: [] },
      objects: { add: [], remove: [] },
    };
    const dropped: string[] = [];
    for (const [key, entry] of this.entries)
      if (!plan.wanted.has(key)) {
        this.gpu.remove(key);
        this.objects.removeRegion(key, this.dirtyObject);
        this.entries.delete(key);
        dropped.push(key);
        change.regions.remove.push({ x: entry.x, z: entry.z });
        if (entry.objectSignature) change.objects.remove.push({ x: entry.x, z: entry.z });
        this.dirtyNeighbors(entry.x, entry.z);
      }
    if (dropped.length) this.post({ type: "drop", keys: dropped });
    for (const [key, value] of plan.wanted) {
      let entry = this.entries.get(key);
      if (!entry) {
        entry = {
          x: value.x,
          z: value.z,
          key,
          visible: value.visible,
          near: false,
          state: "waiting",
          request: 0,
          version: 1,
          prepared: 0,
          published: 0,
          objectSignature: "",
          objectsLoaded: "",
          objectRequest: 0,
          failed: null,
        };
        this.entries.set(key, entry);
        change.regions.add.push({ x: value.x, z: value.z });
      }
      if (entry.visible !== value.visible) this.dirty(entry);
      if (entry.visible && !value.visible) this.gpu.remove(key);
      entry.visible = value.visible;
      entry.near = isNearRegion(value.x, value.z, plan.center, nearRadius);
      const objectSignature = entry.near ? `${plan.center.join("/")}/${nearRadius}` : "";
      if (objectSignature !== entry.objectSignature) {
        if (objectSignature)
          change.objects.add.push({ x: entry.x, z: entry.z, center: [...plan.center], radius: nearRadius });
        else {
          change.objects.remove.push({ x: entry.x, z: entry.z });
          this.objects.removeRegion(key, this.dirtyObject);
          entry.objectsLoaded = "";
        }
        entry.objectRequest++;
        entry.objectSignature = objectSignature;
        entry.objectFailure = undefined;
      }
    }
    change.regions.add.sort((a, b) => regionDistance(a, this.farCenter) - regionDistance(b, this.farCenter));
    change.objects.add.sort((a, b) => regionDistance(a, this.farCenter) - regionDistance(b, this.farCenter));
    if (
      change.regions.add.length ||
      change.regions.remove.length ||
      change.objects.add.length ||
      change.objects.remove.length
    )
      this.source.want(change);
    this.pump();
    this.notifyReadiness();
  }

  private receiveRegion(x: number, z: number, data: ArrayBuffer | null): void {
    const entry = this.entries.get(regionKey(x, z));
    if (this.disposed || !entry) return;
    // 没有方块的区域用只有文件头的编码表示，准备线程照常保存，邻区准备时看到的是空气。
    const buffer = data ?? new Uint32Array([REGION_MAGIC, 0]).buffer;
    this.bytes += buffer.byteLength;
    entry.request = ++this.serial;
    entry.state = "storing";
    entry.failed = null;
    this.post({ type: "put", key: entry.key, request: entry.request, buffer }, [buffer]);
  }

  private async receiveObjects(x: number, z: number, descriptors: ObjectDescriptor[], complete: boolean): Promise<void> {
    const entry = this.entries.get(regionKey(x, z));
    if (this.disposed || !entry || !entry.objectSignature) return;
    const signature = entry.objectSignature,
      request = entry.objectRequest;
    const current = () => !this.disposed && this.entries.get(entry.key) === entry && entry.objectRequest === request;
    try {
      await this.textureChange?.promise;
      if (!current()) return;
      await this.objects.setRegion(entry.key, descriptors, this.registry, this.dirtyObject, current);
      if (current()) entry.objectsLoaded = complete ? signature : "";
    } catch (error) {
      if ((error as Error)?.name !== "AbortError" && current()) {
        // 已就绪的对象仍可绘制，下一份区域快照可以重试失败的对象。
        entry.objectsLoaded = signature;
        entry.objectFailure = `区域 (${x}, ${z}) 的近景外观加载失败：${error}`;
        this.onError(entry.objectFailure);
      }
    } finally {
      this.pump();
      this.notifyReadiness();
    }
  }

  private receiveError(x: number, z: number, error: unknown): void {
    const entry = this.entries.get(regionKey(x, z));
    if (this.disposed || !entry) return;
    entry.failed = String((error as Error)?.message ?? error);
    if (entry.state === "waiting") entry.state = "failed";
    this.notifyReadiness();
    this.onError(`区域 (${x}, ${z}) 加载失败：${entry.failed}`);
  }

  /** 准备线程一次只做一个区域，按离相机由近到远。 */
  private pump(): void {
    if (this.disposed || this.textureChange || !this.center || this.preparing || this.ready.length) return;
    let best: Entry | null = null;
    for (const entry of this.entries.values())
      if (
        entry.visible &&
        entry.state === "stored" &&
        entry.failed === null &&
        entry.prepared < entry.version &&
        (!best || regionDistance(entry, this.farCenter) < regionDistance(best, this.farCenter)) &&
        (!this.windowWaiters || this.sourcesStored(entry))
      )
        best = entry;
    if (!best) return;
    const request = ++this.serial;
    const { x, z } = best;
    // 网格顶点会随消息复制，只发送与目标区域有关的对象。
    const objects = this.objects.references().filter(
      ({ bounds: [low, high], owner, replace }) =>
        (low[0] < (x + 1) * REGION_BLOCKS &&
          high[0] > x * REGION_BLOCKS &&
          low[2] < (z + 1) * REGION_BLOCKS &&
          high[2] > z * REGION_BLOCKS) ||
        (replace && Math.floor(owner[0] / REGION_BLOCKS) === x && Math.floor(owner[2] / REGION_BLOCKS) === z),
    );
    // 近景对象含当前会话的可变 GPU 句柄，只复用没有对象引用的静态地形。
    const cacheKey = this.preparedCache.enabled && !objects.length ? this.preparationKey(best) : undefined;
    const cached = cacheKey && this.preparedCache.get(cacheKey);
    if (cached) {
      best.prepared = best.version;
      this.ready.push({ entry: best, version: best.version, result: cached, cacheKey });
      return;
    }
    this.preparing = { request, entry: best, version: best.version, cacheKey };
    this.post({ type: "prepare", request, x, z, objects });
  }

  /** 离屏调用要等完整窗口，提前准备缺邻区的临时版本只会引起重复构建。 */
  private sourcesStored(entry: Entry): boolean {
    for (let dz = -this.fragmentRadius; dz <= this.fragmentRadius; dz++)
      for (let dx = -this.fragmentRadius; dx <= this.fragmentRadius; dx++)
        if (this.entries.get(regionKey(entry.x + dx, entry.z + dz))?.state !== "stored") return false;
    return true;
  }

  private preparationKey(entry: Entry): string | undefined {
    if (!entry.digest) return;
    const parts = [entry.key, entry.digest];
    for (let dz = -this.fragmentRadius; dz <= this.fragmentRadius; dz++)
      for (let dx = -this.fragmentRadius; dx <= this.fragmentRadius; dx++) {
        if (!dx && !dz) continue;
        const neighbor = this.entries.get(regionKey(entry.x + dx, entry.z + dz));
        if (neighbor?.state !== "stored" || !neighbor.digest) return;
        parts.push(neighbor.digest);
      }
    return parts.join("|");
  }

  /**
   * [Contract] 1) Worker 每次仅允许一个在途 prepare，通过 request 编号丢弃过期回复;
   * 2) textures 回复须检查 this.textureChange 存在后才原子替换目录与材质。
   */
  private message(data: WorkerResponse): void {
    if (this.disposed) return;
    if (data.type === "stored") {
      const entry = this.entries.get(data.key);
      if (entry && entry.request === data.request) {
        entry.state = "stored";
        entry.digest = data.digest;
        this.dirtyNeighbors(entry.x, entry.z);
      }
    } else if (data.type === "textures") {
      const change = this.textureChange;
      if (!change) return;
      try {
        for (const result of data.results) this.gpu.install(result);
        this.renderer.setTextures(change.set);
        for (const [key, version] of change.versions) {
          const entry = this.entries.get(key);
          if (!entry) continue;
          entry.prepared = version;
          entry.published = version;
        }
        change.resolve();
      } catch (error) {
        change.reject(error);
      }
      return;
    } else if (data.type === "prepared") {
      const pending = this.preparing;
      if (!pending || pending.request !== data.request) return;
      this.preparing = null;
      if (this.textureChange) return;
      const entry = this.entries.get(pending.entry.key);
      if (entry === pending.entry && entry.version === pending.version && entry.visible) {
        entry.prepared = pending.version;
        this.ready.push({ entry, version: pending.version, result: data.result, cacheKey: pending.cacheKey });
        this.prepareMS += data.result.stats.prepareMS;
        if (pending.cacheKey) {
          const { words, headers, relocations } = data.result;
          this.preparedCache.set(
            pending.cacheKey,
            data.result,
            words.byteLength + headers.byteLength + relocations.byteLength + pending.cacheKey.length * 2,
          );
        }
      }
    } else if (data.type === "error") {
      if (this.textureChange) {
        this.textureChange.reject(Error(data.error));
        return;
      }
      const entry = this.preparing?.entry ?? (data.key ? this.entries.get(data.key) : undefined);
      if (entry) this.receiveError(entry.x, entry.z, data.error);
      else {
        this.workerFailure = data.error;
        this.onError(data.error);
      }
      this.preparing = null;
    }
    this.pump();
    this.notifyReadiness();
  }

  /** 在绘制前发布一个准备好的区域；每帧最多一个，上传不会让单帧卡顿太久。 */
  publish(): void {
    if (this.disposed || this.textureChange) return;
    const next = this.ready.shift();
    if (next && this.entries.get(next.entry.key) === next.entry && next.entry.version === next.version) {
      try {
        const start = performance.now();
        if (!next.cacheKey || next.entry.publishedKey !== next.cacheKey || !this.gpu.hasRegion(next.entry.key))
          this.gpu.install(next.result);
        next.entry.publishedKey = next.cacheKey;
        this.uploadMS += performance.now() - start;
        next.entry.published = next.version;
      } catch (error) {
        this.receiveError(next.entry.x, next.entry.z, error);
      }
    }
    this.pump();
  }

  private notifyReadiness(): void {
    this.readiness.dispatchEvent(new Event("change"));
  }

  /**
   * [Contract] 1) windowWaiters>0 时强制等邻区全入库再准备，避免离屏重复构建;
   * 2) 主动推进 publish()，窗口切换/失败/关闭/信号取消立即拒绝。
   */
  async waitUntilReady({ objects = true, signal }: { objects?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    this.windowWaiters++;
    try {
      await this.waitForWindow(objects, signal);
    } finally {
      this.windowWaiters--;
      this.pump();
    }
  }

  private async waitForWindow(objects: boolean, signal?: AbortSignal): Promise<void> {
    const version = this.focusVersion;
    for (;;) {
      signal?.throwIfAborted();
      if (this.disposed) throw Error("世界会话已关闭");
      if (!this.center) throw Error("请先用 focus 指定观察窗口");
      if (version !== this.focusVersion) throw Error("等待期间观察窗口已改变");
      if (this.workerFailure) throw Error(this.workerFailure);
      this.publish();
      const stats = this.stats;
      if (stats.failure) throw Error(stats.failure);
      if (objects) {
        for (const entry of this.entries.values())
          if (entry.near && entry.objectFailure) throw Error(entry.objectFailure);
      }
      if (!this.textureChange && !stats.pending && (!objects || !stats.nearPending)) return;
      if (this.ready.length) continue; // 缓存命中可以同步准备出下一个区域。
      // 挂起到下一次状态变化；没有交互帧或等待慢速数据源时也不轮询。
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.readiness.removeEventListener("change", wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.readiness.addEventListener("change", wake);
        signal?.addEventListener("abort", wake);
      });
    }
  }

  /** 这个区域的方块是否已经显示。 */
  published(x: number, z: number): boolean {
    return this.gpu.hasRegion(regionKey(x, z));
  }

  /**
   * [Contract] 1) 已关闭会话显式抛错，不静默修改 renderer;
   * 2) 换材质期间暂停常规准备与发布，完成后在同一帧原子切换并重放暂存的 pendingFocus。
   */
  async setTextures(set: TextureSet): Promise<void> {
    if (this.disposed) throw Error("世界会话已关闭");
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const change: TextureChange = { set, versions: new Map(), promise, resolve, reject };
    this.textureChange = change;
    this.preparedCache.clear();
    this.ready = [];
    for (const entry of this.entries.values()) {
      this.dirty(entry);
      entry.publishedKey = undefined;
    }
    const regions = [...this.gpu.regions.keys()].flatMap((key) => {
      const entry = this.entries.get(key);
      if (!entry) return [];
      change.versions.set(key, entry.version);
      return [{ x: entry.x, z: entry.z }];
    });
    this.post({ type: "textures", catalog: set.catalog, regions, objects: this.objects.references() });
    try {
      await promise;
    } finally {
      this.textureChange = null;
      const deferred = this.pendingFocus;
      this.pendingFocus = null;
      if (deferred && !this.disposed) this.focus(deferred.position, deferred.focus);
      else {
        this.pump();
        this.notifyReadiness();
      }
    }
  }

  get stats(): SessionStats {
    const all = [...this.entries.values()],
      installed = [...this.gpu.regions.values()],
      failed = all.filter((e) => e.failed !== null);
    return {
      wanted: all.filter((e) => e.visible).length,
      loaded: this.gpu.regionCount,
      pending: all.filter(
        (e) => e.failed === null && (e.state !== "stored" || (e.visible && e.published !== e.version)),
      ).length,
      failed: failed.length,
      failure: failed.length ? `区域 (${failed[0].x}, ${failed[0].z}) 加载失败：${failed[0].failed}` : undefined,
      nearPending: all.filter(
        (e) =>
          e.failed === null &&
          e.near &&
          ((e.visible && e.published !== e.version) || e.objectsLoaded !== e.objectSignature),
      ).length,
      sections: installed.reduce((n, e) => n + e.stats.sections, 0),
      bytes: this.bytes,
      usedBytes: this.gpu.usedWords * 4,
      prepareMS: this.prepareMS,
      uploadMS: this.uploadMS,
      objects: this.objects.count,
      unknownBlocks: installed.reduce((n, e) => n + e.stats.unknown, 0),
    };
  }

  /** 关闭数据源与准备线程，清掉对象；GPU 世界留到下一个会话 createWorld 时替换。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingFocus = null;
    this.notifyReadiness();
    this.textureChange?.reject(Error("会话已经关闭"));
    this.preparedCache.clear();
    this.source.close();
    this.worker.terminate();
    this.objects.clear();
    this.ready = [];
  }
}
