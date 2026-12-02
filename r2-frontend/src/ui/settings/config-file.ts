import type { Camera } from "neomega-r2-core";
import { element } from "../layout/dom.ts";
import { frontendConfig } from "./config.ts";
import type { ViewSettings } from "./settings.ts";

export function downloadJSON(filename: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" }));
  const link = document.createElement("a");
  link.download = filename;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** 先校验所有字段并完成可能失败的材质安装，再一起更新设置和控件。 */
export function bindConfigFile(registry: ReturnType<typeof frontendConfig>, settings: ViewSettings,
  camera: Camera, changed: () => void, setTextureSize?: (limit: number) => Promise<void>) {
  const file = element<HTMLInputElement>("config-file");
  const button = element<HTMLButtonElement>("config-import");
  const status = element("config-status");

  async function apply(input: unknown) {
    if (button.disabled) throw Error("正在导入另一份配置");
    const next = registry.import(input);
    button.disabled = true;
    try {
      if (setTextureSize && next.settings.textureSize !== undefined && next.settings.textureSize !== settings.textureSize)
        await setTextureSize(next.settings.textureSize);
      const { appearance, ...display } = next.settings;
      Object.assign(settings.appearance!, appearance);
      Object.assign(settings, display);
      camera.yaw = next.camera.yaw;
      camera.pitch = next.camera.pitch;
      camera.ortho = next.camera.ortho ?? undefined;
      changed();
      status.textContent = ["完整配置已应用", ...next.changes].join("\n");
    } finally {
      button.disabled = false;
    }
  }
  element("config-export").onclick = () => downloadJSON("R2-完整配置.json", registry.export(settings, camera));
  button.onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    file.value = "";
    if (!selected) return;
    try { await apply(JSON.parse(await selected.text())); }
    catch (error) { status.textContent = "导入失败：" + (error instanceof Error ? error.message : error); }
  };
  return apply;
}
