import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });

async function buildSingleHtml({ entry, css, template, outName }) {
  const result = await esbuild.build({
    entryPoints: [path.join(root, "ui", entry)],
    bundle: true,
    format: "esm",
    target: ["es2022"],
    minify: true,
    write: false,
  });

  const jsCode = result.outputFiles[0].text;
  const cssCode = fs.readFileSync(path.join(root, "ui", css), "utf8");
  const tmpl = fs.readFileSync(path.join(root, "ui", template), "utf8");

  const html = tmpl
    .replace("/*__STYLES__*/", () => cssCode)
    .replace("/*__SCRIPT__*/", () => jsCode);

  const outFile = path.join(distDir, outName);
  fs.writeFileSync(outFile, html, "utf8");
  console.log(`Built ${outFile} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KiB)`);
}

await buildSingleHtml({
  entry: "app.js",
  css: "styles.css",
  template: "template.html",
  outName: "app.html",
});

await buildSingleHtml({
  entry: "inline.js",
  css: "inline.css",
  template: "inline-template.html",
  outName: "inline.html",
});
