import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");
const assetsDir = path.join(__dirname, "assets");
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(assetsDir, { recursive: true });

const jsResult = await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "ui", "app.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const rawCss = fs.readFileSync(path.join(__dirname, "src", "ui", "styles.css"), "utf8");
const cssResult = await esbuild.transform(rawCss, { loader: "css", minify: true });
const css = cssResult.code.replace(/<\/style>/gi, "<\\/style>");

const template = fs.readFileSync(path.join(__dirname, "src", "ui", "index.html"), "utf8");
const js = jsResult.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");

// Ship mermaid.min.js as a separate local asset loaded lazily only when a doc contains Mermaid diagrams
const mermaidSrc = path.join(__dirname, "node_modules", "mermaid", "dist", "mermaid.min.js");
const mermaidDest = path.join(assetsDir, "mermaid.min.js");
fs.copyFileSync(mermaidSrc, mermaidDest);

const output = template
  .replace("/*__INLINE_CSS__*/", () => css)
  .replace("/*__INLINE_JS__*/", () => js);

const outPath = path.join(distDir, "app.html");
fs.writeFileSync(outPath, output, "utf8");
console.log(`Built ${outPath} (${(Buffer.byteLength(output, "utf8") / 1024).toFixed(1)} KiB)`);

const serverOutPath = path.join(distDir, "server.cjs");
await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "server.mjs")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node20"],
  minify: true,
  define: { "import.meta.url": "undefined" },
  outfile: serverOutPath,
});
const serverSize = fs.statSync(serverOutPath).size;
console.log(`Built ${serverOutPath} (${(serverSize / 1024).toFixed(1)} KiB)`);
console.log(`Copied ${mermaidDest} (${(fs.statSync(mermaidDest).size / 1024).toFixed(1)} KiB, lazy offline asset)`);
