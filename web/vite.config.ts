import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function collectFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.isFile() && !entry.name.endsWith(".tsbuildinfo")) out.push(full);
  }
  return out;
}

function computeBuildInfo(): { version: string; buildId: string } {
  const webRoot = __dirname;
  let version = "0.1.0";
  try {
    version = JSON.parse(fs.readFileSync(path.join(webRoot, "package.json"), "utf8")).version || version;
  } catch { /* fallback */ }

  if (process.env.GITHUB_SHA) {
    return { version, buildId: `${version}-${process.env.GITHUB_SHA.slice(0, 10)}` };
  }

  // Deterministic content hash so rebuilding unchanged sources does not fake a new build.
  const hash = crypto.createHash("sha256");
  const files = [
    ...collectFiles(path.join(webRoot, "src")),
    path.join(webRoot, "index.html"),
    path.join(webRoot, "package.json"),
    path.join(webRoot, "vite.config.ts"),
  ].sort();
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    hash.update(path.relative(webRoot, file));
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return { version, buildId: `${version}-${hash.digest("hex").slice(0, 12)}` };
}

const buildInfo = computeBuildInfo();

function buildVersionPlugin(): Plugin {
  let outDir = "dist";
  return {
    name: "detexam-version-json",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "version.json"), JSON.stringify(buildInfo, null, 2) + "\n");
    },
  };
}

export default defineConfig({
  define: {
    __DETEXAM_BUILD_ID__: JSON.stringify(buildInfo.buildId),
  },
  plugins: [react(), buildVersionPlugin()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:4173", changeOrigin: false },
      "/gateway": { target: "http://127.0.0.1:4173", changeOrigin: false },
    },
  },
});
