import assert from "node:assert/strict";
import test from "node:test";
import { ByteCache } from "../src/session/byte-cache.ts";
import { WorldSession } from "../src/session/session.ts";
import { hashSections } from "../src/scene/codec.ts";

function createMockGPU() {
  const regions = new Map();
  return {
    origin: [0, -64, 0],
    size: [1536, 512, 1536],
    regions,
    allocator: { used: 0 },
    hasRegion(key) { return regions.has(key); },
    get regionCount() { return regions.size; },
    get usedWords() { return this.allocator.used; },
    setWindow() {},
    remove(key) { regions.delete(key); },
    install(result) { regions.set(result.key, result); },
  };
}

function createMockObjects(getRefs = () => []) {
  return {
    get count() { return 0; },
    removeRegion: () => false,
    references: getRefs,
    setRegion: async () => false,
    clear() {},
  };
}

// 只替代 Worker 和显存提交，仍通过公开数据源接口驱动真实会话的失败、邻区更新和重试。
test("失败区域退出等待，邻区完成不会掩盖错误，重新提交后恢复", async (t) => {
  const workers = [];
  class TestWorker {
    messages = [];
    constructor() { workers.push(this); }
    postMessage(message) { this.messages.push(message); }
    reply(data) { this.onmessage({ data }); }
    terminate() {}
  }
  let sink;
  const wanted = [], errors = [];
  const source = {
    open(value) { sink = value; },
    want(change) { wanted.push(change); },
    close() {},
  };
  const gpu = createMockGPU();
  const renderer = {
    catalog: { models: [] }, states: new Uint32Array(),
    createWorld: () => gpu,
    objects: createMockObjects(),
  };
  const session = new WorldSession(renderer, source, {
    registry: {},
    onError: (message) => errors.push(message),
    createWorker: () => new TestWorker(),
  });
  t.after(() => session.dispose());
  session.focus([8, 64, 8], { nearRadius: 2, farRadius: 8 });
  assert.ok(session.stats.nearPending > 0);
  for (const { x, z } of wanted[0].regions.add) sink.error(x, z, Error("不支持数字 ID 格式"));
  assert.equal(session.stats.pending, 0);
  assert.equal(session.stats.nearPending, 0);
  assert.equal(session.stats.failed, wanted[0].regions.add.length);
  assert.match(session.stats.failure, /区域 .*加载失败：不支持数字 ID 格式/);
  assert.match(errors[0], /加载失败/);
  const worker = workers[0];
  sink.region(1, 0, null);
  let put = worker.messages.at(-1);
  worker.reply({ type: "stored", key: put.key, request: put.request });
  assert.equal(session.stats.failed, wanted[0].regions.add.length - 1, "邻区就绪不能清除本区错误");
  assert.equal(session.stats.nearPending, 0);
  sink.region(0, 0, null);
  put = worker.messages.at(-1);
  worker.reply({ type: "stored", key: put.key, request: put.request });
  assert.equal(session.stats.failed, wanted[0].regions.add.length - 2);
  assert.equal(session.stats.nearPending, 1, "本区数据重交后重新等待发布");
  sink.objects(0, 0, []);
  await new Promise((resolve) => setImmediate(resolve));
  const prepare = worker.messages.findLast((message) => message.type === "prepare");
  worker.reply({ type: "prepared", request: prepare.request, result: {
    key: "0/0", stats: { sections: 0, unknown: 0, prepareMS: 0 },
  } });
  session.publish();
  assert.equal(session.stats.nearPending, 0);
  session.focus([8192, 64, 8192], { nearRadius: 2, farRadius: 8 });
  assert.equal(session.stats.failed, 0);
  assert.equal(session.stats.failure, undefined);

  // 半径以区块给出，数据源应只收到整数区域坐标，包括负半轴上的窗口。
  session.focus([-145, 64, -145], { nearRadius: 1, farRadius: 1 });
  assert.equal(session.stats.wanted, 4);
  assert.ok(wanted.at(-1).regions.add.every(({ x, z }) => Number.isInteger(x) && Number.isInteger(z)));
  const requests = wanted.length;
  session.focus([-145, 64, -145], { nearRadius: 1, farRadius: 8 });
  assert.equal(wanted.length, requests);
  session.focus([-145, 64, -145], { nearRadius: 1, farRadius: 9 });
  assert.equal(session.stats.wanted, 16);
});

test("离屏等待推进发布，区分近景、失败、切换、取消和关闭", async () => {
  let sink, request;
  const gpu = createMockGPU();
  const session = new WorldSession(
    { catalog: { models: [] }, createWorld: () => gpu, objects: createMockObjects() },
    { open(s) { sink = s; }, want(r) { request = r; }, close() {} },
    {
      registry: {},
      onError() {},
      createWorker: () => ({
        onmessage: null,
        onerror: null,
        postMessage(m) {
          if (m.type === "put") setImmediate(() => this.onmessage({ data: { ...m, type: "stored" } }));
          if (m.type === "prepare") setImmediate(() => this.onmessage({ data: {
            type: "prepared", request: m.request,
            result: { key: m.x + "/" + m.z, stats: { sections: 0, unknown: 0, prepareMS: 0 } },
          } }));
        },
        terminate() {},
      }),
    },
  );
  await assert.rejects(session.waitUntilReady(), /focus/);
  assert.throws(() => session.focus([0, 64, 0], { nearRadius: -1, farRadius: 8 }), RangeError);
  session.focus([0, 64, 0], { nearRadius: 1, farRadius: 8 });
  for (const { x, z } of request.regions.add) sink.region(x, z, null);
  await session.waitUntilReady({ objects: false });
  assert.equal(session.stats.loaded, session.stats.wanted);
  assert.ok(session.stats.nearPending > 0);
  const controller = new AbortController();
  const canceled = session.waitUntilReady({ signal: controller.signal });
  controller.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  for (const { x, z } of request.objects.add) sink.objects(x, z, []);
  await session.waitUntilReady();
  sink.error(0, 0, Error("坏区块"));
  await assert.rejects(session.waitUntilReady(), /坏区块/);
  session.focus([8192, 64, 0], { nearRadius: 1, farRadius: 8 });
  const changed = session.waitUntilReady();
  session.focus([16384, 64, 0], { nearRadius: 1, farRadius: 8 });
  await assert.rejects(changed, /窗口已改变/);
  const closed = session.waitUntilReady();
  session.dispose();
  await assert.rejects(closed, /已关闭/);
  await assert.rejects(session.setTextures({ catalog: { models: [] } }), /已关闭/);
});

test("回访复用静态区域，邻区更新、近景对象和换材质时重建，换材质期间的 focus 随后重放", async (t) => {
  const builds = [];
  let releaseTextures;
  let sink, neighborVersion = 1, objects = [];
  const wantedCenters = [];
  const world = new WorldSession(
    {
      catalog: { models: [] }, setTextures() {},
      createWorld: () => createMockGPU(),
      objects: createMockObjects(() => objects),
    },
    {
      open(s) { sink = s; },
      close() {},
      want(change) {
        wantedCenters.push(change.center);
        for (const { x, z } of change.regions.add)
          sink.region(x, z, Uint8Array.of(x === 1 && z === 0 ? neighborVersion : 1).buffer);
      },
    },
    {
      registry: {},
      createWorker: () => ({
        onmessage: null,
        onerror: null,
        postMessage(m) {
          const reply = (data) => setImmediate(() => this.onmessage({ data }));
          if (m.type === "put") reply({ type: "stored", key: m.key, request: m.request, digest: String(new Uint8Array(m.buffer)[0]) });
          if (m.type === "prepare") {
            const key = m.x + "/" + m.z;
            builds.push(key);
            reply({
              type: "prepared", request: m.request,
              result: {
                key,
                words: new Uint32Array(1), headers: new Uint32Array(), relocations: new Uint32Array(),
                stats: { sections: 0, unknown: 0, prepareMS: 1 },
              },
            });
          }
          if (m.type === "textures") {
            if (releaseTextures) {
              const finish = () => reply({ type: "textures", results: [] });
              releaseTextures(finish);
            } else {
              reply({ type: "textures", results: [] });
            }
          }
        },
        terminate() {},
      }),
    },
  );
  t.after(() => world.dispose());
  const visit = async (x) => {
    world.focus([x, 64, 0], { farRadius: 8, nearRadius: 1 });
    await world.waitUntilReady({ objects: false });
  };
  const times = () => builds.filter((key) => key === "0/0").length;
  await visit(0);
  assert.equal(times(), 1);
  await visit(2048); await visit(0);
  assert.equal(times(), 1, "已验证区域和邻区内容相同");
  await visit(2048); neighborVersion++;
  await visit(0); assert.equal(times(), 2, "可能伸入目标的邻区内容已变");
  await visit(2048);
  objects = [{ bounds: [[0, 0, 0], [1, 1, 1]], owner: [0, 0, 0], replace: false, ids: [1] }];
  await visit(0); assert.equal(times(), 3, "有近景引用时绕过静态缓存");
  await visit(2048); objects = [];
  await world.setTextures({ catalog: { models: [] } });
  await visit(0); assert.equal(times(), 4, "旧材质下的非活动缓存也要失效");

  // 验证 setTextures 进行中调用 focus 不会被静默丢弃，而是在换材质结束后重放。
  let resumeTextures;
  releaseTextures = (fn) => { resumeTextures = fn; };
  const texPromise = world.setTextures({ catalog: { models: [] } });
  const before = wantedCenters.length;
  world.focus([4096, 64, 0], { farRadius: 8, nearRadius: 1 });
  assert.equal(wantedCenters.length, before, "换材质期间暂缓触发 want");
  resumeTextures();
  await texPromise;
  assert.equal(wantedCenters.length, before + 1, "换材质完成后重放暂存 focus");
  assert.deepEqual(wantedCenters.at(-1), [4096, 0]);
});

test("hashSections 拒绝非 4 字节对齐与截断的 TLP4 缓冲", () => {
  assert.throws(() => [...hashSections(new ArrayBuffer(3))], /无法识别/);
  assert.throws(() => [...hashSections(new Uint32Array([0x34504c54, 1, 0, 0, 0]).buffer)], /不完整/);
  assert.throws(() => [...hashSections(new Uint32Array([0x34504c54, 1, 0, 0, 0, 1, 5, 0]).buffer)], /越界/);
});

test("按字节预算淘汰冷区，更新和超大区域都能释放旧条目", () => {
  const evicted = [], cache = new ByteCache(2048, (key) => evicted.push(key));
  cache.set("a", 1, 512); cache.set("b", 2, 512);
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3, 512);
  assert.deepEqual(evicted, ["b"]);
  cache.set("a", 4, 2048);
  assert.equal(cache.get("a"), undefined);
  assert.deepEqual(evicted, ["b", "a"]);
  assert.equal(cache.get("c"), 3);
  cache.clear(); assert.equal(cache.get("c"), undefined);
});

test("运行中缩小缓存按最近访问顺序逐项淘汰，关闭后可以重新启用", () => {
  const evicted = [], cache = new ByteCache(3 * 512, (key) => evicted.push(key));
  for (const key of ["a", "b", "c"]) cache.set(key, key, 0);
  cache.get("a");
  cache.resize(512);
  assert.deepEqual(evicted, ["b", "c"]);
  assert.equal(cache.get("a"), "a");
  assert.throws(() => cache.resize(NaN));
  cache.resize(0);
  assert.equal(cache.enabled, false);
  assert.deepEqual(evicted, ["b", "c", "a"]);
  cache.set("d", "d", 0);
  assert.equal(cache.get("d"), undefined);
  cache.resize(1024);
  cache.set("d", "d", 0);
  assert.equal(cache.get("d"), "d");
});
