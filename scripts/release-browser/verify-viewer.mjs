// 对最终交付的 HTML 验收，包含两份与本次发布逐字节相同的归档。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Script } from "node:vm";

const [directory, materials = directory] = process.argv.slice(2);
const html = readFileSync(join(directory, "r2link-viewer.html"), "utf8");
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
assert.equal(scripts.length, 1, "Viewer 应只有一个内联入口");
const [, attributes, code] = scripts[0];
assert.equal(attributes.trim(), "");
new Script(code); // 经典脚本不能含有静态 import 或 export。
assert.doesNotMatch(code, /\b(?:import|fetch)\s*\(\s*["'`]\.\.?\//);
assert.doesNotMatch(code, /new URL\(\s*["'`]\.\.?\/[^"'`]*\.js["'`]/);
assert.doesNotMatch(html, /<link\b[^>]*\bhref\s*=/i);
for (const name of ["default-materials.zip", "material-info.zip"]) {
  const expected = readFileSync(join(materials, name)).toString("base64");
  assert.ok(code.includes(expected), `Viewer 缺少本次发布的 ${name}`);
}
console.log("单文件 Viewer 的内联脚本和两份资源包验证通过");
