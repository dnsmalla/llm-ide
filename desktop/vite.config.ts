import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";
import { baseName, needsPatch, patchMonacoSource } from "./scripts/monaco-freeze-patch.ts";
import { ALL_FEATURES, compiledFeatures } from "../ui/screens/shell/features.ts";

const appVersion = (JSON.parse(readFileSync(new URL("./src-tauri/tauri.conf.json", import.meta.url), "utf8")) as { version?: string }).version ?? "dev";

// The feature profile for this build: `LLMIDE_BUILD_FEATURES=agent_chat,file_explorer,...` (unset/empty = all).
// Dependencies are closed here too, so a build cannot contain Graph without Explorer. The booleans are injected as
// `__FEATURE_*__` defines; screens.tsx uses them in dead branches, which Rollup removes together with the chunk.
const requested = (process.env.LLMIDE_BUILD_FEATURES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => (ALL_FEATURES as readonly string[]).includes(s));
const compiled = compiledFeatures(Object.fromEntries(ALL_FEATURES.map((f) => [f, requested.length === 0 || requested.includes(f)])));
// Loop, Auto Tasks and Controller are one optional module. Without loop-kit they are
// not registered even when the build profile does not exclude them.
const hasLoopKit = existsSync(fileURLToPath(new URL("../loop-kit/packages/core/src/index.ts", import.meta.url)));
// The autotasks package imports the core by its package name, which only resolves after the workspace install.
if (hasLoopKit && !existsSync(fileURLToPath(new URL("../loop-kit/node_modules/@dnsmalla/loop-kit-core", import.meta.url)))) {
  throw new Error("loop-kit is checked out but its packages are not installed: run `make loopkit-install` (or `npm ci --prefix loop-kit`).");
}
const autoTasksOn = compiled.has("auto_tasks") && hasLoopKit;
const featureDefines: Record<string, string> = {};
for (const f of ALL_FEATURES) {
  featureDefines[`__FEATURE_${f.toUpperCase()}__`] = JSON.stringify(f === "auto_tasks" ? autoTasksOn : compiled.has(f));
}

// Monaco ships its own, older copy of DOMPurify (with known advisories) at
// esm/vs/base/browser/dompurify/dompurify.js, imported by relative path, so an npm
// override cannot reach it. Redirect that import to the pinned `dompurify` package
// (package.json, exact version). `scripts/check-dompurify.mjs` verifies the build.
const useNpmDompurify = (): Plugin => ({
  name: "llmide-monaco-dompurify",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (!importer || !/monaco-editor\/esm\//.test(importer.replaceAll("\\", "/"))) return null;
    if (!/\/dompurify\/dompurify\.js$/.test(source)) return null;
    return this.resolve("dompurify", importer, { ...options, skipSelf: true });
  },
});

// Tauri's `freezePrototype` freezes Object.prototype (a hardening we keep). Monaco assigns `toString` on plain
// namespace objects in five files at module init; under a frozen prototype that throws and the editor never
// loads ("Attempted to assign to readonly property."). Rewrite just those assignments to defineProperty.
const freezeSafeMonaco = (): Plugin => ({
  name: "llmide-monaco-frozen-prototype",
  enforce: "pre",
  transform(code, id) {
    if (!needsPatch(id)) return null;
    const next = patchMonacoSource(code, baseName(id));
    return next === code ? null : { code: next, map: null };
  },
});


// xterm (and its WebGL addon) evaluates `namespace.toString = fn` on a plain `{}`. Tauri freezes
// Object.prototype, so the inherited `toString` is read-only and the whole lazy terminal chunk throws
// "Attempted to assign to readonly property." Define the own property instead (same technique as Monaco).
const patchXtermFreeze = (code: string): string =>
  code.replace(/([A-Za-z_$][\w$]*)\.toString=([A-Za-z_$][\w$]*)/g, 'Object.defineProperty($1,"toString",{value:$2,writable:true,configurable:true})');

const xtermFile = (id: string): boolean => /node_modules[\\/]@xterm[\\/](xterm|addon-webgl)[\\/]lib[\\/].*\.m?js$/.test(id);

const freezeSafeXterm = (): Plugin => ({
  name: "llmide-xterm-frozen-prototype",
  enforce: "pre",
  transform(code, id) {
    if (!xtermFile(id)) return null;
    const next = patchXtermFreeze(code);
    return next === code ? null : { code: next, map: null };
  },
});

// Tauri expects a fixed dev port (see src-tauri/tauri.conf.json devUrl).
export default defineConfig({
  plugins: [useNpmDompurify(), freezeSafeMonaco(), freezeSafeXterm(), react()],
  resolve: {
    // @llmide/ui-kit is consumed from source (../ui/kit): one React for kit and app.
    alias: [
      { find: /^@tauri-apps\/api\/event$/, replacement: fileURLToPath(new URL("./node_modules/@tauri-apps/api/event.js", import.meta.url)) },
      { find: /^@llmide\/ui-kit\/styles\.css$/, replacement: fileURLToPath(new URL("../ui/kit/src/styles/kit.css", import.meta.url)) },
      { find: /^@llmide\/ui-kit$/, replacement: fileURLToPath(new URL("../ui/kit/src/index.ts", import.meta.url)) },
      { find: /^#auto-task\/(.*)$/, replacement: fileURLToPath(new URL(autoTasksOn ? "../ui/screens/autotasks/native/" : "../ui/screens/autotask-stub/", import.meta.url)) + "$1" },
      // Shared screens import Loop core through this alias. The base build uses the
      // generated fallback modules, so Vite never resolves loop-kit when it is absent.
      { find: /^#loop-core\/(.*)$/, replacement: fileURLToPath(new URL(hasLoopKit ? "../ui/screens/loop/native/" : "../ui/screens/loop-core-stub/", import.meta.url)) + "$1" },
      // Optional loop-kit screens: the base build gets a stub, a full build gets the screen.
      { find: /^@feature\/loop$/, replacement: fileURLToPath(new URL(autoTasksOn ? "../ui/screens/loop/index.tsx" : "../ui/screens/loop/index.stub.tsx", import.meta.url)) },
      { find: /^@feature\/task$/, replacement: fileURLToPath(new URL(autoTasksOn ? "../ui/screens/task/index.tsx" : "../ui/screens/task/index.stub.tsx", import.meta.url)) },
      { find: /^@feature\/autotasks$/, replacement: fileURLToPath(new URL(autoTasksOn ? "../ui/screens/autotasks/index.tsx" : "../ui/screens/autotasks/index.stub.tsx", import.meta.url)) },
      { find: /^@feature\/controller$/, replacement: fileURLToPath(new URL(autoTasksOn ? "../ui/screens/controller/index.tsx" : "../ui/screens/controller/index.stub.tsx", import.meta.url)) },
      { find: /^@feature\/controller-host$/, replacement: fileURLToPath(new URL(autoTasksOn ? "../ui/screens/controller/engine/controller-host.ts" : "../ui/screens/controller/engine/controller-host.stub.ts", import.meta.url)) },
      // Phase 3 screens live in ../ui/screens/<name> (one owner per folder; see ui/screens/README.md).
      { find: /^@llmide\/screens\/(.*)$/, replacement: fileURLToPath(new URL("../ui/screens/", import.meta.url)) + "$1" },
      // The System (Agentic OS) page is graph-kit's React view, consumed from the submodule source.
      { find: /^@dnsmalla\/graph-kit-web$/, replacement: fileURLToPath(new URL("../graph-kit/web/src/index.ts", import.meta.url)) },
      // graph-kit web's source imports three (a peer dependency there); the desktop ships its own pinned copy, so notices,
      // the dependency audit and the SBOM see it. Resolve exactly, so graph-kit/web's dev copy is never bundled.
      { find: /^three\/examples\/jsm\/(.*)$/, replacement: fileURLToPath(new URL("./node_modules/three/examples/jsm/", import.meta.url)) + "$1" },
      { find: /^three$/, replacement: fileURLToPath(new URL("./node_modules/three/build/three.module.js", import.meta.url)) },
    ],
    // graphology and sigma (ui/screens/graph) and qrcode-generator (ui/screens/settings) are imported outside desktop/:
    // resolve them from here too.
    dedupe: ["react", "react-dom", "graphology", "sigma", "three", "qrcode-generator"],
  },
  optimizeDeps: {
    esbuildOptions: {
      plugins: [
        {
          // Same redirect for the dev pre-bundle (esbuild does not run Vite plugins).
          name: "llmide-monaco-dompurify",
          setup(build) {
            build.onResolve({ filter: /\/dompurify\/dompurify\.js$/ }, async (args) => {
              if (!args.importer.replaceAll("\\", "/").includes("monaco-editor/esm/")) return null;
              return build.resolve("dompurify", { resolveDir: args.resolveDir, kind: args.kind });
            });
          },
        },
        {
          // The frozen-prototype patch for the dev pre-bundle (same rewrite as the Vite plugin above).
          name: "llmide-monaco-frozen-prototype",
          setup(build) {
            build.onLoad({ filter: /monaco-editor[\\/]esm[\\/].*\.js$/ }, (args) => {
              if (!needsPatch(args.path)) return null;
              const src = readFileSync(args.path, "utf8");
              return { contents: patchMonacoSource(src, baseName(args.path)), loader: "js" };
            });
          },
        },
        {
          // Same frozen-prototype rewrite for xterm in the dev pre-bundle.
          name: "llmide-xterm-frozen-prototype",
          setup(build) {
            build.onLoad({ filter: /@xterm[\\/](xterm|addon-webgl)[\\/]lib[\\/].*\.m?js$/ }, (args) => {
              return { contents: patchXtermFreeze(readFileSync(args.path, "utf8")), loader: "js" };
            });
          },
        },
      ],
    },
  },
  // Shown in Settings > About (the webview cannot read package.json or ask the host for it).
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    ...featureDefines,
  },
  clearScreen: false,
  server: { port: 5173, strictPort: true, host: "127.0.0.1", fs: { allow: [".."] } },
  build: {
    target: "es2022",
    // The app loads its chunks from its own bundle on disk, not the network, and only on demand. The big ones are
    // vendor code by design: Monaco's ts.worker (~7 MB), the explorer editor host with Monaco (~4 MB) and three.js
    // on the System page (~1.5 MB). Vite's default 500 kB limit warned on every build; a new chunk above this is real.
    chunkSizeWarningLimit: 7500,
    // Gzip sizes describe network transfer, which a desktop bundle never does; skipping them saves build time.
    reportCompressedSize: false,
  },
});
