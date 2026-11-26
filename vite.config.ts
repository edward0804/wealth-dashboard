import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

function collectFilesRecursive(dir: string, baseDir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, baseDir));
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

function computeSrcBuildVersion(rootDir: string): string {
  const srcDir = path.resolve(rootDir, "src");
  const hash = crypto.createHash("sha256");
  const files = collectFilesRecursive(srcDir, srcDir);
  for (const rel of files) {
    hash.update(`src/${rel}`);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(srcDir, rel)));
    hash.update("\0");
  }

  const extraInputs: ReadonlyArray<{ rel: string; stripCacheName?: boolean }> = [
    { rel: "apps-script/Code.gs" },
    { rel: "public/manifest.json" },
    { rel: "public/sw.js", stripCacheName: true }
  ];
  for (const item of extraInputs) {
    const fullPath = path.resolve(rootDir, item.rel);
    if (!fs.existsSync(fullPath)) continue;
    hash.update(item.rel);
    hash.update("\0");
    if (item.stripCacheName) {
      const content = fs
        .readFileSync(fullPath, "utf8")
        .replace(/^const CACHE_NAME = "wealth-pwa-shell-[^"]+";\r?\n?/m, "");
      hash.update(content, "utf8");
    } else {
      hash.update(fs.readFileSync(fullPath));
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

function syncDualTargetsPlugin(buildVersion: string): Plugin {
  const rootDir = import.meta.dirname;
  return {
    name: "sync-dual-singlefile-targets",
    apply: "build",
    closeBundle() {
      const builtHtmlPath = path.resolve(rootDir, "dist/index.html");
      if (!fs.existsSync(builtHtmlPath)) {
        throw new Error(`Expected built HTML at ${builtHtmlPath}`);
      }
      const html = fs.readFileSync(builtHtmlPath, "utf8");
      const targets = [
        path.resolve(rootDir, "public/index.html"),
        path.resolve(rootDir, "apps-script/Index.html")
      ];
      for (const dest of targets) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, html, "utf8");
      }

      // Automatically sync Apps Script backend Code.gs into public/gas/Code.gs (single source of truth)
      const gasSrcPath = path.resolve(rootDir, "apps-script/Code.gs");
      const gasPublicPath = path.resolve(rootDir, "public/gas/Code.gs");
      if (fs.existsSync(gasSrcPath)) {
        fs.mkdirSync(path.dirname(gasPublicPath), { recursive: true });
        fs.writeFileSync(gasPublicPath, fs.readFileSync(gasSrcPath, "utf8"), "utf8");
      }

      // Emit deterministic PWA build version manifest for zero-reinstall OTA self-updates
      const versionPath = path.resolve(rootDir, "public/version.json");
      fs.writeFileSync(
        versionPath,
        JSON.stringify({ version: buildVersion }, null, 2) + "\n",
        "utf8"
      );

      // Keep Service Worker cache namespace automatically aligned with the current build version
      const swPath = path.resolve(rootDir, "public/sw.js");
      if (fs.existsSync(swPath)) {
        const swSrc = fs.readFileSync(swPath, "utf8");
        const nextSw = swSrc.replace(
          /const CACHE_NAME = "wealth-pwa-shell-[^"]+";/,
          `const CACHE_NAME = "wealth-pwa-shell-${buildVersion}";`
        );
        if (nextSw !== swSrc) {
          fs.writeFileSync(swPath, nextSw, "utf8");
        }
      }
    }
  };
}

const buildVersion = computeSrcBuildVersion(import.meta.dirname);

export default defineConfig({
  root: "src",
  publicDir: false,
  define: {
    __APP_BUILD_VERSION__: JSON.stringify(buildVersion)
  },
  plugins: [viteSingleFile(), syncDualTargetsPlugin(buildVersion)],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    minify: true,
    cssCodeSplit: false,
    modulePreload: false,
    assetsInlineLimit: 100000000
  }
});
