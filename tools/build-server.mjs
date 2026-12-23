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

/** The packages the bundles load from node_modules at runtime. */
function importedPackages(metafiles) {
    const imports = metafiles.flatMap(({ inputs }) => Object.values(inputs).flatMap(({ imports }) => imports));
    const packages = imports.filter(({ path: specifier, external }) => external && !isBuiltin(specifier));
    return new Set(packages.map(({ path: specifier }) => packageName(specifier)));
}

function refuse(names, problem) {
    if (names.length) throw new Error(`${problem}: ${names.join(", ")}`);
}

function assertDependencies(metafiles) {
    const imported = importedPackages(metafiles);
    const { dependencies } = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8"));
    const missing = [...imported.difference(DEVELOPMENT_IMPORTS)].filter((name) => !(name in dependencies));
    refuse(missing, "The server imports packages missing from dependencies");
    const needed = imported.union(UNIMPORTED_DEPENDENCIES);
    refuse(
        Object.keys(dependencies).filter((name) => !needed.has(name)),
        "The server does not import these dependencies",
    );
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
