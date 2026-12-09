import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { RELOAD_ON_FAILED_SCRIPT } from "./src/web/reload-on-failed-script.mjs";
import { writeRegistries } from "./tools/api-areas.mjs";

writeRegistries(import.meta.dirname);

/** Puts the reload for a script that failed to load first in <head>, inline (src/web/reload-on-failed-script.ts). */
const reloadOnFailedScript: Plugin = {
    name: "fastploy-reload-on-failed-script",
    transformIndexHtml: () => [
        {
            tag: "script",
            attrs: { type: "module", async: true },
            children: RELOAD_ON_FAILED_SCRIPT,
            injectTo: "head-prepend",
        },
    ],
};

/** The dashboard: a single-page app built into dist/web, which the API serves (src/api/host/spa.ts). */
export default defineConfig({
    root: path.resolve(import.meta.dirname, "src/web"),
    publicDir: path.resolve(import.meta.dirname, "public"),
    plugins: [react(), reloadOnFailedScript],
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    build: {
        outDir: path.resolve(import.meta.dirname, "dist/web"),
        emptyOutDir: true,
        // A release deploys over the previous one: hashed names let a page that is still open load its own chunks.
        assetsDir: "assets",
    },
});
