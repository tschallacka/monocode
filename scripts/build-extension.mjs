// Builds the browser extension twice over: unpacked in build/browser-extension,
// to load in a browser while developing, and as one file in dist/, which the
// app carries and unpacks for its user (src-tauri/src/browser_setup.rs).
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build as bundle } from "esbuild";
import { build as buildPages } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "extension");
const out = path.join(root, "build", "browser-extension");
const packed = path.join(root, "dist", "browser-extension.json");
// Stands in for the build's own hash until every file is there to hash.
const PLACEHOLDER = "@@MONOCODE_EXTENSION_BUILD@@";

// The highlighter knows some 230 languages, 9 MB of them. Code in any other
// language than these shows without colours in the panel.
const LANGUAGES = new Set(
  `astro bash bat c clojure cmake cpp csharp css csv dart diff docker dockerfile
   dotenv elixir erlang fish git-commit go graphql groovy haskell hcl html http
   ini java javascript jinja json json5 jsonc jsonl jsx julia kotlin latex less
   log lua make makefile markdown mdx nginx nix objective-c ocaml perl php
   powershell prisma proto python r regex ruby rust sass scala scss shellscript
   shellsession solidity sql svelte swift terraform toml tsx twig typescript vue
   vue-html wasm xml yaml zig zsh`.split(/\s+/),
);
/** @returns {import("vite").Plugin} */
const fewerLanguages = () => ({
  name: "fewer-languages",
  enforce: "pre",
  resolveId(id) {
    const name = /^@shikijs\/langs\/([\w-]+)$/.exec(id)?.[1];
    return name && !LANGUAGES.has(name) ? `\0plain-language:${name}` : null;
  },
  load(id) {
    if (!id.startsWith("\0plain-language:")) return null;
    const name = id.slice(id.indexOf(":") + 1);
    return `export default ${JSON.stringify([
      { name, scopeName: `source.${name}`, patterns: [], repository: {} },
    ])}`;
  },
});

const chunks = {
  chunkFileNames: "assets/c-[hash].js",
  manualChunks: (id) =>
    id.startsWith("\0plain-language:") ? "plain-languages" : undefined,
};

await rm(out, { recursive: true, force: true });

await buildPages({
  root,
  configFile: false,
  logLevel: "warn",
  base: "./",
  publicDir: false,
  plugins: [fewerLanguages(), react(), tailwindcss()],
  worker: {
    format: "es",
    plugins: () => [fewerLanguages()],
    rollupOptions: { output: chunks },
  },
  build: {
    outDir: out,
    target: "chrome120",
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 4_000,
    rollupOptions: {
      input: path.join(root, "browser-panel.html"),
      output: { ...chunks, entryFileNames: "assets/panel-[hash].js" },
    },
  },
});

// Service workers and content scripts are single classic scripts.
await bundle({
  entryPoints: ["background", "content"].map((name) =>
    path.join(source, "src", `${name}.ts`),
  ),
  outdir: out,
  bundle: true,
  format: "iife",
  target: "chrome120",
  minify: true,
  define: { __EXTENSION_BUILD__: JSON.stringify(PLACEHOLDER) },
});

const { version } = JSON.parse(
  await readFile(path.join(root, "package.json"), "utf8"),
);
const manifest = JSON.parse(
  await readFile(path.join(source, "manifest.json"), "utf8"),
);
// Browsers take digits only: 0.16.0-beta.2 becomes 0.16.0.
manifest.version = version.replace(/[^\d.].*$/, "");
manifest.version_name = version;
await writeFile(
  path.join(out, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
await cp(path.join(source, "icons"), path.join(out, "icons"), {
  recursive: true,
});

const names = (await readdir(out, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
  .map((entry) =>
    path
      .relative(out, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join("/"),
  )
  .sort();
const reserved = names.filter((name) => /(^|\/)_/.test(name));
if (reserved.length)
  throw new Error(`Browsers refuse names that start with "_": ${reserved}`);
const hash = createHash("sha256");
for (const name of names)
  hash.update(name).update(await readFile(path.join(out, name)));
const id = `${version}-${hash.digest("hex").slice(0, 12)}`;

const worker = path.join(out, "background.js");
const code = await readFile(worker, "utf8");
if (!code.includes(PLACEHOLDER))
  throw new Error("The background script lost its build id");
await writeFile(worker, code.replaceAll(PLACEHOLDER, id));
await writeFile(
  path.join(out, "build.json"),
  `${JSON.stringify({ build: id })}\n`,
);

const files = {};
for (const name of [...names, "build.json"])
  files[name] = (await readFile(path.join(out, name))).toString("base64");
await mkdir(path.dirname(packed), { recursive: true });
await writeFile(packed, JSON.stringify({ build: id, files }));
// Read on every start of the app, unlike the package itself.
await writeFile(
  packed.replace(/\.json$/, ".build.json"),
  JSON.stringify({ build: id }),
);
const size = Object.values(files).reduce((sum, file) => sum + file.length, 0);
console.log(
  `browser extension ${id}: ${names.length + 1} files, ${Math.round((size * 0.75) / 1024)} KiB`,
);
