import { terrainCacheDefaultsMiB } from "neomega-r2-core";
import { appearanceDefaults as defaults, type Appearance } from "./appearance.ts";
import { windowResolution, type ViewSettings } from "./settings.ts";
import { choice, ConfigRegistry, objectValue, range, toggle } from "./registry.ts";

export const maxTerrainCacheMiB = 4096;
export const configFormat = "neomega-r2-frontend-config";
export type ConfigProfile = "viewer" | "embedded" | "snapshot";
type Display = Required<Omit<ViewSettings, "appearance" | "textureSize">>;
type CameraConfig = { yaw: number; pitch: number; ortho: number | null };

const color = (name: string, defaultValue: string) => ({
  name, defaultValue, description: "sRGB 颜色，格式为 #RRGGBB。", accepts: (v: unknown) => typeof v === "string" && /^#[\da-f]{6}$/i.test(v),
});

const appearance = new ConfigRegistry<Appearance>({
  fov: range("垂直视场角（度）", defaults.fov, 30, 115),
  exposureEV: range("曝光补偿（EV）", defaults.exposureEV, -4, 4),
  autoExposure: toggle("自动曝光", defaults.autoExposure, "随场景亮度调整曝光。"),
  manualSun: toggle("手动太阳位置", defaults.manualSun, "固定太阳位置，同时暂停时间流动。"),
  azimuth: range("太阳方位角（度）", defaults.azimuth, 0, 359),
  elevation: range("太阳高度角（度）", defaults.elevation, 1, 90),
  directColor: color("直射光颜色", defaults.directColor),
  autoSunColor: toggle("自动太阳光色", defaults.autoSunColor, "根据太阳高度调整光色。"),
  directStrength: range("直射光强度", defaults.directStrength, 0, 8),
  skyColor: color("天空补光颜色", defaults.skyColor),
  skyStrength: range("天空补光强度", defaults.skyStrength, 0, 8),
  airOpacity: range("薄雾每百格衰减（%）", defaults.airOpacity, 0, 65),
  solarHaze: toggle("太阳薄雾", defaults.solarHaze, "显示朝向太阳的雾光。"),
  cloudShadows: toggle("云影", defaults.cloudShadows, "启用云层投影。"),
});

const camera = new ConfigRegistry<CameraConfig>({
  yaw: { name: "镜头朝向", description: "弧度。", defaultValue: 0, accepts: Number.isFinite },
  pitch: range("俯仰角（弧度）", 0, -Math.PI / 2, Math.PI / 2),
  ortho: { name: "主镜头正交跨度", defaultValue: null, description: "透视填 null。正交填垂直跨度（方块），上限 65536。",
    accepts: v => v === null || (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 65536) },
});
const material = new ConfigRegistry({ textureSize: choice("贴图尺寸上限（像素）", 128, [16, 32, 64, 128, 256, 512]) });

/** 三个入口保留各自的开场视距和渲染档位。文件、初始值和本机持久化共用同一组字段。 */
export function frontendConfig(profile: ConfigProfile = "viewer", hasMaterialControls = true) {
  const embedded = profile === "embedded";
  const farRadii = [16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 96];
  if (embedded) farRadii.unshift(8);
  const display = new ConfigRegistry<Display>({
    nearRadius: range("近景视距（区块）", embedded ? 4 : profile === "snapshot" ? 1 : 2, 1, 16, true),
    farRadius: choice("远景视距（区块）", embedded ? 8 : 32, farRadii),
    resolution: { name: "窗口渲染倍率", defaultValue: "1", description: '正数形式的字符串，例如 "1.5"。',
      accepts: v => typeof v === "string" && /^(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v) && Number.isFinite(Number(v)) && Number(v) > 0 },
    speed: choice("移动速度（方块/秒）", 32, [16, 32, 64, 128]),
    tier: choice("渲染档位", profile === "snapshot" ? "basic" : "shading", ["voxel", "basic", "shading"] as const),
    time: range("世界时刻（小时）", 10, 0, 24),
    timeFlow: toggle("时间流动", profile === "viewer", "让世界时刻随时间推进。"),
    fog: toggle("远景雾", true, "在视距边缘显示雾。"),
    stillAccumulation: toggle("静止累积", false, "镜头静止时累积样本，同时暂停时间流动。"),
    superResolution: choice("超分画质增强", "off", ["off", "cnn-xs", "cnn-s"] as const),
    saveSuperResolution2x: toggle("以超分尺寸保存", false, "开启超分时按两倍尺寸输出。"),
    accumulationFilter: choice("累积降噪", "light", ["off", "light", "medium", "high"] as const),
    photoScale: choice("拍照尺寸倍率", 1, [1, 2, 3, 4]),
    photoSupersample: choice("拍照超采样边长", 1, [1, 2, 4]),
    exportScale: choice("导出当前画面尺寸倍率", 1, [1, 2, 3, 4]),
    exportSupersample: choice("导出超采样边长", 1, [1, 2, 4], "全景也使用此值，总采样数为其平方。"),
    rawTerrainCacheMiB: range("原始地形缓存（MiB）", terrainCacheDefaultsMiB.raw, 0, maxTerrainCacheMiB, true, "R2Link 重访区域时可复用已接收的数据。0 关闭，按需占用内存。"),
    preparedTerrainCacheMiB: range("已准备地形缓存（MiB）", terrainCacheDefaultsMiB.prepared, 0, maxTerrainCacheMiB, true, "重访区域时可复用已构建的静态地形。0 关闭，按需占用内存。"),
    debug: choice("求交显示", 0, [0, 1, 2, 3], "依次为正常、热力图、路径、深度。"),
    hierarchy: toggle("空域与均匀立方体跳跃", true, "允许射线跳过连续空域和均匀立方体。"),
    fragments: toggle("跨格片段", true, "绘制模型伸入相邻格子的部分。"),
  });

  function readSettings(input: unknown, changes: string[] = []) {
    const settings = display.read(input, "settings", changes);
    const src = objectValue(input) ? input : {};
    const lighting = appearance.read(src.appearance, "settings.appearance", changes);
    if (settings.timeFlow && (settings.stillAccumulation || lighting.manualSun)) {
      settings.timeFlow = false;
      changes.push("已暂停时间流动，以使用静止累积或手动太阳位置");
    }
    return { ...settings, appearance: lighting, ...(hasMaterialControls && material.read(src, "settings", changes)) };
  }
  return {
    readSettings,
    /** 从旧版浏览器设置或 HTML 快照恢复，并迁移历史字段。 */
    restore(input: unknown) {
      const src = objectValue(input) ? { ...input } : {};
      if (typeof src.resolution === "string") src.resolution = windowResolution(src.resolution);
      if (objectValue(src.appearance) && !Object.hasOwn(src.appearance, "autoSunColor"))
        src.appearance = { ...src.appearance, autoSunColor: true };
      if (!objectValue(src.appearance)) delete src.appearance;
      return readSettings(src);
    },
    export(settings: ViewSettings, pose: { yaw: number; pitch: number; ortho?: number }) {
      return {
        format: configFormat, version: 1, settings: readSettings(settings),
        camera: camera.read({ yaw: pose.yaw, pitch: pose.pitch, ortho: pose.ortho ?? null }, "camera", []),
        guide: { settings: { ...display.guide(), ...(hasMaterialControls && material.guide()), appearance: appearance.guide() }, camera: camera.guide() },
      };
    },
    import(input: unknown) {
      if (!objectValue(input) || input.format !== configFormat) throw Error("请选择 R2 完整配置 JSON 文件");
      if (input.version !== 1) throw Error("不支持这份完整配置的版本：" + String(input.version));
      if (!objectValue(input.settings)) throw Error("完整配置缺少 settings 对象");
      const changes: string[] = [];
      const settings = readSettings(input.settings, changes);
      const known = new Set([...display.keys(), "appearance", ...(hasMaterialControls ? material.keys() : [])]);
      const unknown = Object.keys(input.settings).filter(key => !known.has(key));
      if (objectValue(input.settings.appearance))
        for (const key of Object.keys(input.settings.appearance))
          if (!appearance.keys().includes(key)) unknown.push("appearance." + key);
      if (objectValue(input.camera))
        for (const key of Object.keys(input.camera))
          if (!camera.keys().includes(key)) unknown.push("camera." + key);
      if (unknown.length) changes.push("已忽略未支持的字段：" + unknown.join("、"));
      return { settings, camera: camera.read(input.camera, "camera", changes), changes };
    },
  };
}
