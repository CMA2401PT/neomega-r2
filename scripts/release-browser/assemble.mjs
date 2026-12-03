// 从各包自己的构建产物组装 Go 宿主网页、浏览器发布目录或独立 R2Link HTML。
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const root = resolve(scripts, "../..");
const frontend = join(root, "r2-frontend");
const [mode, output, materials] = process.argv.slice(2);
if (!["web", "standalone", "viewer-html"].includes(mode) || (mode !== "viewer-html" && !output)) {
  throw Error("用法：node assemble.mjs web 输出目录 或 standalone|viewer-html 输出目录 [材质目录]");
}
const out = resolve(output ?? join(scripts, "dist/standalone"));
mkdirSync(out, { recursive: true });
if (mode !== "viewer-html") {
  for (const [pkg, name] of [["r2-core", "r2-core.js"], ["r2-link", "r2-link.js"], ["r2-mc", "r2-mc.js"], ["assets-utils", "r2-materials.js"]]) {
    copyFileSync(join(root, pkg, "dist/release", name), join(out, name));
  }
}
if (mode === "web") {
  for (const name of ["r2-frontend.js", "style.css"]) copyFileSync(join(frontend, "dist/web", name), join(out, name));
} else {
  const assets = resolve(materials ?? join(process.env.R2_GENERATED ?? join(root, "assets-utils/generated/26.3"), "browser-materials"));
  const options = {
    bundle: true, format: "esm", minify: true, target: "es2022", legalComments: "inline",
    banner: { js: "/*!\n" + readFileSync(join(assets, "THIRD_PARTY_NOTICES.txt"), "utf8") + "\n*/" },
    define: {
      DEFAULT_PACK: JSON.stringify(readFileSync(join(assets, "default-materials.zip")).toString("base64")),
      MATERIAL_RECIPE: JSON.stringify(readFileSync(join(assets, "material-info.zip")).toString("base64")),
    },
  };
  if (mode === "standalone") {
    for (const name of ["default-materials.zip", "material-info.zip", "THIRD_PARTY_NOTICES.txt"]) {
      copyFileSync(join(assets, name), join(out, name));
    }
    await build({ ...options, entryPoints: [join(scripts, "player.mjs")], outfile: join(out, "r2-frontend.js") });
    // 仓库中的示例直接加载 COS。发布包中的同一页改用同目录的模块和材质。
    const examples = join(root, "examples");
    for (const name of readdirSync(examples).filter(name => name.endsWith(".html"))) {
      const html = readFileSync(join(examples, name), "utf8");
      writeFileSync(join(out, name), html.replaceAll("https://omega-1259160345.cos.accelerate.myqcloud.com/r2/", "./"));
    }
  }

  const viewer = await build({
    ...options, entryPoints: [join(scripts, "viewer.mjs")], format: "iife", write: false, metafile: true,
    alias: {
      "neomega-r2-link": join(root, "r2-link/dist/release/r2-link.js"),
      "neomega-r2-materials": join(root, "assets-utils/dist/release/r2-materials.js"),
    },
    define: { ...options.define, "import.meta.url": "document.baseURI" },
  });
  if (Object.values(viewer.metafile.outputs).some(file => file.imports.length)) throw Error("Viewer 仍依赖外部模块");
  const template = readFileSync(join(scripts, "viewer.html"), "utf8");
  const css = readFileSync(join(frontend, "dist/web/style.css"), "utf8");
  const script = viewer.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const html = template.replace("/* R2_STYLE */", () => css).replace("/* R2_SCRIPT */", () => script);
  const path = join(out, "r2link-viewer.html");
  writeFileSync(path, html);
  console.log(`${path}（${Buffer.byteLength(html)} 字节）`);
}
