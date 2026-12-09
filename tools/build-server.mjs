#!/usr/bin/env node
// Builds the control plane's server code into dist/: the process (main.mjs, with a chunk per dynamically loaded part,
// so the worker never loads Socket.IO), the configuration preload the image requires first (runtime-env.js), and the
// operator scripts. `node tools/build-server.mjs <dir>` builds into another directory. Dependencies stay in node_modules; `@/` paths resolve through tsconfig.json.
import { rmSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const projectRoot = path.resolve(import.meta.dirname, "..");
const outdir = path.resolve(process.argv[2] ?? path.join(projectRoot, "dist"));
const shared = {
    bundle: true,
    platform: "node",
    target: "node26",
    packages: "external",
    tsconfig: path.join(projectRoot, "tsconfig.json"),
    sourcemap: true,
    legalComments: "none",
    logLevel: "warning",
};

for (const entry of ["main.mjs", "chunks"]) rmSync(path.join(outdir, entry), { recursive: true, force: true });

await build({
    ...shared,
    entryPoints: { main: path.join(projectRoot, "src/main.ts") },
    outdir,
    format: "esm",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    outExtension: { ".js": ".mjs" },
    banner: {
        js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
    },
});

await build({
    ...shared,
    entryPoints: {
        "runtime-env": path.join(projectRoot, "src/server/config/runtime-env.ts"),
        "reencrypt-secrets": path.join(projectRoot, "src/server/platform/reencrypt-secrets.ts"),
        "revoke-credentials": path.join(projectRoot, "src/server/platform/revoke-credentials.ts"),
    },
    outdir,
    format: "cjs",
});
