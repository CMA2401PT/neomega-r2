// 参数组在不同世界之间复用同一套画面设置。坐标属于世界，材质资源由宿主管理。
import type { Camera } from "neomega-r2-core";
import { configFormat, type frontendConfig } from "./config.ts";
import { downloadJSON } from "./config-file.ts";
import { appearanceDefaults, type Appearance } from "./appearance.ts";
import { element } from "../layout/dom.ts";
import { settingInputs, windowResolution, type ViewSettings } from "./settings.ts";

const libraryKey = "neomega-r2-render-presets";
const format = "neomega-r2-render-preset";
type Preset = {
  format: typeof format;
  version: 1;
  name: string;
  camera: Pick<Camera, "yaw" | "pitch" | "ortho">;
  settings: ViewSettings & { appearance: Appearance };
};

/** 文件与本机列表使用同一格式；逐项读取，避免夹带宿主路径或场景坐标。 */
function capture(name: string, settings: ViewSettings, appearance: Appearance, camera: Preset["camera"]): Preset {
  const inputs = Object.fromEntries(settingInputs.map(([, key]) => [key, settings[key]])) as Pick<ViewSettings, typeof settingInputs[number][1]>;
  return {
    format, version: 1, name,
    camera: { yaw: camera.yaw, pitch: camera.pitch, ortho: camera.ortho },
    settings: {
      ...inputs, tier: settings.tier, timeFlow: settings.timeFlow, stillAccumulation: settings.stillAccumulation,
      appearance: { ...appearance },
    },
  };
}

/** 先按界面实际支持的范围校验整份文件，再一起应用；无效文件不会留下半套设置。 */
function decode(value: unknown, registry: ReturnType<typeof frontendConfig>): Preset {
  function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("参数组格式不正确");
    return value as Record<string, unknown>;
  }
  const data = record(value);
  if (data.format !== format || data.version !== 1) throw Error("无法识别这份渲染参数组");
  if (typeof data.name !== "string" || !data.name.trim()) throw Error("参数组缺少名称");
  const s = record(data.settings), a = record(s.appearance), c = record(data.camera);
  // 旧参数组中的直射色调叠加在随太阳高度变化的预设上。
  if (!("autoSunColor" in a)) a.autoSunColor = true;
  // 旧参数组保存的是未经降噪的画面。
  if (!("accumulationFilter" in s)) s.accumulationFilter = "off";
  if (!("superResolution" in s) || s.superResolution === "cnn-m") s.superResolution = "off";
  s.saveSuperResolution2x ??= false;
  if (typeof s.resolution === "string") s.resolution = windowResolution(s.resolution);
  // 历史格式要求画面字段齐全。构造白名单后再用完整配置的注册器校验，
  // 即使文件夹带设备调优字段，也只会应用参数组支持的设置。
  const display: Record<string, unknown> = {};
  for (const key of [...settingInputs.map(([, key]) => key), "tier", "timeFlow", "stillAccumulation"]) {
    if (!Object.hasOwn(s, key)) throw Error("参数组缺少 " + key);
    display[key] = s[key];
  }
  const lighting: Record<string, unknown> = {};
  for (const key of Object.keys(appearanceDefaults)) {
    if (!Object.hasOwn(a, key)) throw Error("参数组缺少 " + key);
    lighting[key] = a[key];
  }
  if (s.timeFlow === true && s.stillAccumulation === true) throw Error("时间流动与静止累积不能同时开启");
  if (s.timeFlow === true && a.manualSun === true) display.timeFlow = false;
  if (!Object.hasOwn(c, "yaw") || !Object.hasOwn(c, "pitch") || c.ortho === null) throw Error("相机方向或正交视野无效");
  const result = registry.import({
    format: configFormat, version: 1, settings: { ...display, appearance: lighting },
    camera: { yaw: c.yaw, pitch: c.pitch, ortho: c.ortho ?? null },
  });
  if (result.changes.length) throw Error("参数组无效：" + result.changes.join("、"));
  const { yaw, pitch, ortho } = result.camera;
  return capture(data.name.trim(), result.settings, result.settings.appearance, { yaw, pitch, ortho: ortho ?? undefined });
}

export interface PresetBindOptions {
  registry: ReturnType<typeof frontendConfig>;
  settings: ViewSettings;
  appearance: Appearance;
  camera: Camera;
  changed(): void;
  notify(message: string): void;
  importConfig(value: unknown): Promise<string>;
}

/** 在设置中管理本机参数组，文件选择与画面拖放共用同一条导入路径。 */
export function bindPresets({
  registry,
  settings,
  appearance,
  camera,
  changed,
  notify,
  importConfig,
}: PresetBindOptions) {
  const list = element<HTMLSelectElement>("preset-list"), dialog = element<HTMLDialogElement>("preset-dialog");
  const name = element<HTMLInputElement>("preset-name"), fileInput = element<HTMLInputElement>("preset-file");
  const load = element<HTMLButtonElement>("preset-load"), remove = element<HTMLButtonElement>("preset-delete");
  const events = new AbortController();
  let library: Preset[] = [], currentName = "";

  function refreshList(selected: string) {
    list.replaceChildren(...library.map(group => new Option(group.name, group.name)));
    if (!library.length) list.add(new Option("暂无参数组", ""));
    if (library.some(group => group.name === selected)) list.value = selected;
    list.disabled = load.disabled = remove.disabled = !library.length;
  }
  function readLibrary() {
    const parsed: unknown = JSON.parse(localStorage.getItem(libraryKey) ?? "[]");
    if (!Array.isArray(parsed)) throw Error("本机参数组列表已损坏");
    library = parsed as Preset[];
  }
  function defaultName() {
    let number = 1;
    while (library.some(group => group.name === "参数组-" + number)) number++;
    return "参数组-" + number;
  }
  function apply(group: Preset) {
    const { appearance: lighting, ...display } = group.settings;
    Object.assign(appearance, lighting);
    Object.assign(settings, display);
    camera.yaw = group.camera.yaw;
    camera.pitch = group.camera.pitch;
    camera.ortho = group.camera.ortho;
    currentName = group.name;
    changed();
    notify("已应用「" + group.name + "」");
  }
  function reload() {
    try { readLibrary(); } catch (error) { notify("无法读取本机参数组：" + error); }
    refreshList(list.value);
  }
  reload();
  window.addEventListener("storage", event => { if (!event.key || event.key === libraryKey) reload(); }, { signal: events.signal });
  element("preset-save").onclick = () => {
    name.value = defaultName();
    name.setCustomValidity("");
    dialog.showModal();
    name.select();
  };
  name.oninput = () => name.setCustomValidity("");
  element("preset-cancel").onclick = () => dialog.close();
  element<HTMLFormElement>("preset-form").onsubmit = event => {
    event.preventDefault();
    const title = name.value.trim();
    try {
      readLibrary();
      if (!title || library.some(group => group.name === title)) {
        name.setCustomValidity(title ? "已有同名参数组，请换一个名字" : "请输入名称");
        name.reportValidity();
        return;
      }
      const next = [...library, capture(title, settings, appearance, camera)];
      localStorage.setItem(libraryKey, JSON.stringify(next));
      library = next;
      currentName = title;
      refreshList(title);
      dialog.close();
      notify("已保存「" + title + "」");
    } catch (error) { notify("保存失败：" + error); }
  };
  load.onclick = () => {
    try { apply(decode(library[list.selectedIndex], registry)); } catch (error) { notify(String(error)); }
  };
  remove.onclick = () => {
    const title = list.value;
    try {
      readLibrary();
      const next = library.filter(group => group.name !== title);
      localStorage.setItem(libraryKey, JSON.stringify(next));
      library = next;
      if (currentName === title) currentName = "";
      refreshList("");
      notify("已删除「" + title + "」");
    } catch (error) { notify("删除失败：" + error); }
  };
  element("preset-export").onclick = () => {
    const group = capture(currentName || defaultName(), settings, appearance, camera);
    downloadJSON(group.name.replace(/[\\/:*?"<>|]/g, "_") + ".json", group);
  };
  async function importFile(file: File, dropped = false) {
    try {
      const data = JSON.parse(await file.text());
      if (dropped && data?.format === configFormat) {
        const message = await importConfig(data);
        notify(message);
      } else apply(decode(data, registry));
    } catch (error) { notify("导入失败：" + error); }
  }
  element("preset-import").onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (file) void importFile(file);
    fileInput.value = "";
  };
  // 打开存档的对话框有自己的拖放操作，交给它处理。
  window.addEventListener("dragover", event => {
    if (!document.querySelector("dialog[open]") && event.dataTransfer?.types.includes("Files")) event.preventDefault();
  }, { signal: events.signal });
  window.addEventListener("drop", event => {
    if (document.querySelector("dialog[open]") || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    const files = event.dataTransfer.files;
    if (files.length === 1 && /\.json$/i.test(files[0].name)) void importFile(files[0], true);
    else notify("请拖入一个渲染参数组或完整配置 JSON 文件");
  }, { signal: events.signal });
  return () => events.abort();
}
