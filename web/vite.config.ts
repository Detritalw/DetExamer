import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function buildVersionPlugin(): Plugin {
  let outDir = "dist";
  return {
    name: "detexam-version-json",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      let version = "0.1.0";
      try {
        version = JSON.parse(fs.readFileSync(path.resolve(__dirname, "package.json"), "utf8")).version || version;
      } catch { /* fallback */ }
      const buildId = process.env.GITHUB_SHA
        ? `${version}-${process.env.GITHUB_SHA.slice(0, 10)}`
        : `${version}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "version.json"), JSON.stringify({ version, buildId }, null, 2) + "\n");
    },
  };
}

export default defineConfig({
  plugins: [react(), buildVersionPlugin()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:4173", changeOrigin: false },
      "/gateway": { target: "http://127.0.0.1:4173", changeOrigin: false },
    },
  },
});
