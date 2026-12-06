// Bouwt public/: app.js + Tesseract (worker, wasm-core, Nederlandse taaldata) lokaal, geen CDN.
import { build } from "esbuild";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const opts = { bundle: true, minify: true, format: "iife", target: "es2020" };
await build({ ...opts, entryPoints: ["src/main.js"], outfile: "public/app.js" });

mkdirSync("public/tess", { recursive: true });
const core = "node_modules/tesseract.js-core/";
for (const f of readdirSync(core).filter((f) => f.endsWith("lstm.wasm.js"))) cpSync(core + f, "public/tess/" + f);
cpSync("node_modules/tesseract.js/dist/worker.min.js", "public/tess/worker.min.js");
cpSync("node_modules/@tesseract.js-data/nld/4.0.0_best_int/nld.traineddata.gz", "public/tess/nld.traineddata.gz");
mkdirSync("public/fonts", { recursive: true });
const font = "node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-";
cpSync(font + "latin-wght-normal.woff2", "public/fonts/is-latin.woff2");
cpSync(font + "latin-ext-wght-normal.woff2", "public/fonts/is-latin-ext.woff2");
// cache-busting: nieuwe versie wordt altijd geladen
const v = Date.now().toString(36);
writeFileSync("public/index.html", readFileSync("public/index.html", "utf8").replace(/(app\.js|style\.css)(\?v=\w+)?/g, `$1?v=${v}`));
console.log("klaar");
