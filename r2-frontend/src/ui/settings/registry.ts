/** 每一项在注册时声明名称、用途、默认值及接受的输入。导入只从已注册的键取值。 */
export interface ConfigItem<T> {
  name: string;
  description: string;
  defaultValue: T;
  accepts(value: unknown): boolean;
}

export function objectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class ConfigRegistry<T extends object> {
  private readonly items: { [K in keyof T]-?: ConfigItem<T[K]> };

  constructor(items: { [K in keyof T]-?: ConfigItem<T[K]> }) {
    this.items = items;
    for (const item of Object.values<ConfigItem<unknown>>(items)) {
      if (!item.accepts(item.defaultValue)) throw Error("注册的默认值无效：" + item.name);
    }
  }

  read(value: unknown, group: string, changes: string[]): T {
    if (value !== undefined && !objectValue(value)) changes.push(group + " 应为 JSON 对象，已恢复该组默认值");
    const values = objectValue(value) ? value : {};
    const entries = Object.entries<ConfigItem<unknown>>(this.items).map(([key, item]) => {
      if (Object.hasOwn(values, key)) {
        if (item.accepts(values[key])) return [key, values[key]];
        changes.push(`${item.name}（${group}.${key}）已恢复为 ${JSON.stringify(item.defaultValue)}`);
      }
      return [key, item.defaultValue];
    });
    return Object.fromEntries(entries) as T;
  }

  keys() { return Object.keys(this.items); }

  guide() {
    return Object.fromEntries(Object.entries<ConfigItem<unknown>>(this.items).map(([key, item]) =>
      [key, `${item.name}。默认值 ${JSON.stringify(item.defaultValue)}。${item.description}`]));
  }
}

export function range(name: string, defaultValue: number, min: number, max: number, integer = false, detail = ""): ConfigItem<number> {
  return {
    name, defaultValue, description: `${min} 至 ${max} 的${integer ? "整数" : "数值"}。${detail}`,
    accepts: v => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isInteger(v)),
  };
}

export function choice<T extends string | number>(name: string, defaultValue: T, values: readonly T[], detail = ""): ConfigItem<T> {
  return { name, defaultValue, description: "可选 " + values.map(v => JSON.stringify(v)).join("、") + "。" + detail,
    accepts: v => values.some(option => option === v) };
}

export function toggle(name: string, defaultValue: boolean, description: string): ConfigItem<boolean> {
  return { name, defaultValue, description, accepts: v => typeof v === "boolean" };
}
