#!/usr/bin/env node
// Builds the control plane's server code into dist/: the process (main.mjs, with a chunk per dynamically loaded part,
// so the worker never loads Socket.IO), the configuration preload the image requires first (runtime-env.js), and the
// operator scripts. `node tools/build-server.mjs <dir>` builds into another directory. Dependencies stay in node_modules; `@/` paths resolve through tsconfig.json.
// The image installs only package.json's `dependencies`, so the build fails unless they are exactly the packages the
// server code imports: the dashboard's packages, which Vite bundles, belong in `devDependencies`.
import { readFileSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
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
    metafile: true,
    legalComments: "none",
    logLevel: "warning",
};
/**
 * Dependencies the server code does not import: the Prisma CLI `migrate deploy` runs, the addon ws loads when it is
 * installed, and the peer React Email's renderer loads to render emails.
 */
const UNIMPORTED_DEPENDENCIES = new Set(["prisma", "bufferutil", "react-dom"]);
/** The development server alone loads Vite (src/api/host/spa.ts). */
const DEVELOPMENT_IMPORTS = new Set(["vite"]);

function packageName(specifier) {
    const parts = specifier.split("/");
    return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function assertDependencies(metafiles) {
    const imported = new Set();
    for (const { inputs } of metafiles)
        for (const input of Object.values(inputs))
            for (const { path: specifier, external } of input.imports)
                if (external && !isBuiltin(specifier)) imported.add(packageName(specifier));
    const { dependencies } = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8"));
    const listed = new Set(Object.keys(dependencies));
    const missing = [...imported].filter((name) => !listed.has(name) && !DEVELOPMENT_IMPORTS.has(name));
    const unused = [...listed].filter((name) => !imported.has(name) && !UNIMPORTED_DEPENDENCIES.has(name));
    if (missing.length) throw new Error(`The server imports packages missing from dependencies: ${missing.join(", ")}`);
    if (unused.length) throw new Error(`The server does not import these dependencies: ${unused.join(", ")}`);
}

for (const entry of ["main.mjs", "chunks"]) rmSync(path.join(outdir, entry), { recursive: true, force: true });

const main = await build({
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

const scripts = await build({
    ...shared,
    entryPoints: {
        "runtime-env": path.join(projectRoot, "src/server/config/runtime-env.ts"),
        "reencrypt-secrets": path.join(projectRoot, "src/server/platform/reencrypt-secrets.ts"),
        "revoke-credentials": path.join(projectRoot, "src/server/platform/revoke-credentials.ts"),
    },
    outdir,
    format: "cjs",
});

assertDependencies([main.metafile, scripts.metafile]);
