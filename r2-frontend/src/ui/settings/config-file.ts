import type { Camera } from "neomega-r2-core";
import { element } from "../layout/dom.ts";
import { frontendConfig } from "./config.ts";
import type { ViewSettings } from "./settings.ts";

export function downloadBlob(filename: string, blob: Blob, revokeMs = 60000): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = filename;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), revokeMs);
}

export function downloadJSON(filename: string, value: unknown): void {
  downloadBlob(filename, new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" }));
}

export interface ConfigFileOptions {
  registry: ReturnType<typeof frontendConfig>;
  settings: ViewSettings;
  camera: Camera;
  changed(): void;
  setTextureSize?: (limit: number) => Promise<void>;
}

/** 先校验所有字段并完成可能失败的材质安装，再一起更新设置和控件，返回状态提示文本。 */
export function bindConfigFile({ registry, settings, camera, changed, setTextureSize }: ConfigFileOptions) {
  const file = element<HTMLInputElement>("config-file");
  const button = element<HTMLButtonElement>("config-import");
  const status = element("config-status");

  async function apply(input: unknown): Promise<string> {
    if (button.disabled) throw Error("正在导入另一份配置");
    const next = registry.import(input);
    button.disabled = true;
    try {
      if (setTextureSize && next.settings.textureSize !== undefined && next.settings.textureSize !== settings.textureSize)
        await setTextureSize(next.settings.textureSize);
      const { appearance, ...display } = next.settings;
      if (settings.appearance) Object.assign(settings.appearance, appearance);
      else settings.appearance = { ...appearance };
      Object.assign(settings, display);
      camera.yaw = next.camera.yaw;
      camera.pitch = next.camera.pitch;
      camera.ortho = next.camera.ortho ?? undefined;
      changed();
      const summary = ["完整配置已应用", ...next.changes].join("\n");
      status.textContent = summary;
      return summary;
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
    try {
      await apply(JSON.parse(await selected.text()));
    } catch (error) {
      status.textContent = "导入失败：" + (error instanceof Error ? error.message : error);
    }
  };
  return apply;
}
