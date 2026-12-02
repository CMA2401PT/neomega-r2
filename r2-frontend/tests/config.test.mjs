import assert from "node:assert/strict";
import test from "node:test";
import { frontendConfig } from "../src/ui/settings/config.ts";
import { ConfigRegistry, range } from "../src/ui/settings/registry.ts";

const registry = frontendConfig();
const pose = { yaw: -0.7, pitch: -0.32, ortho: 240 };
const file = () => registry.export(registry.readSettings({ timeFlow: false }), pose);

test("完整配置往返保留合法值，且每个值都有说明", () => {
  const exported = file();
  Object.assign(exported.settings, { rawTerrainCacheMiB: 0, preparedTerrainCacheMiB: 4096, textureSize: 256 });
  exported.settings.appearance.directColor = "#ab44ef";
  const parsed = registry.import(JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(parsed.changes, []);
  assert.deepEqual(registry.export(parsed.settings, parsed.camera), exported);
  assert.deepEqual(Object.keys(exported.guide.settings).sort(), Object.keys(exported.settings).sort());
  assert.deepEqual(Object.keys(exported.guide.settings.appearance).sort(), Object.keys(exported.settings.appearance).sort());
});

test("只回退错误字段，忽略未注册键和来自文件的校验说明", () => {
  for (const bad of ["蛋炒饭", "512", 1.5, -1, 4097, false, null, {}, []]) {
    const data = file();
    Object.assign(data.settings, { rawTerrainCacheMiB: bad, preparedTerrainCacheMiB: 1024, fog: "true", fgo: true });
    data.guide.settings.rawTerrainCacheMiB = "任意字符串";
    data.settings.appearance.fov = 80;
    delete data.settings.exportSupersample;
    const { settings, changes } = registry.import(data);
    assert.equal(settings.rawTerrainCacheMiB, 128);
    assert.equal(settings.preparedTerrainCacheMiB, 1024);
    assert.equal(settings.exportSupersample, 1);
    assert.equal(settings.appearance.fov, 80);
    assert.equal(settings.fog, true);
    assert.equal(Object.hasOwn(settings, "fgo"), false);
    assert.match(changes.join(" "), /rawTerrainCacheMiB.*128/);
    assert.match(changes.join(" "), /fgo/);
  }
});

test("完整配置拒绝错误文件或版本，组内错误独立回退", () => {
  for (const data of [null, {}, { ...file(), format: "neomega-r2-render-preset" }, { ...file(), version: 2 }, { ...file(), settings: [] }])
    assert.throws(() => registry.import(data));
  const data = file();
  data.settings.appearance = "坏了";
  const result = registry.import(data);
  assert.equal(result.settings.appearance.fov, 65);
  assert.deepEqual(result.camera, pose);
  assert.match(result.changes.join(" "), /appearance/);
  assert.throws(() => new ConfigRegistry({ bad: range("示例", -1, 0, 10) }));
});

test("旧设置迁移、入口默认值与互斥设置", () => {
  const settings = registry.restore({ resolution: "native-2", appearance: { fov: 90 }, nearRadius: "4" });
  assert.equal(settings.resolution, "2");
  assert.equal(settings.appearance.autoSunColor, true);
  assert.equal(settings.nearRadius, 2);
  assert.equal(registry.restore(null).appearance.autoSunColor, false);
  assert.equal(frontendConfig("embedded").restore({}).farRadius, 8);
  assert.equal(frontendConfig("snapshot", false).restore({}).tier, "basic");
  assert.equal(Object.hasOwn(frontendConfig("snapshot", false).restore({}), "textureSize"), false);
  const data = file();
  Object.assign(data.settings, { timeFlow: true, stillAccumulation: true });
  const result = registry.import(data);
  assert.equal(result.settings.timeFlow, false);
  assert.equal(result.settings.stillAccumulation, true);
  assert.match(result.changes.join(" "), /暂停时间流动/);
});
