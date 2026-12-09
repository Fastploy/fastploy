#!/usr/bin/env node
/**
 * Writes the `/api/app` registries from the area files, so a pull request that adds an area edits no shared list and
 * two that add different areas never conflict. An area is a contracts file in src/shared/contracts/app exporting one
 * `<area>Contracts` object, and src/api/app/<area>.routes.ts exporting its `<area>Routes`. This script writes
 * `areas.generated.ts` beside each (Git ignores both), importing every area in the order of the areas' names:
 * `appContracts` spreads the contracts and `appRoutes` the routes, so both keep one order and their types.
 *
 * Vitest's config, `yarn typecheck`, `yarn build`, `yarn dev:watch` and CI's setup run it. Run it yourself after adding
 * an area while an editor or a dev server is open:
 *
 *     node tools/api-areas.mjs
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GENERATED = "areas.generated.ts";
const HEADER = "// Written by tools/api-areas.mjs from the area files beside it. Git ignores it; do not edit.\n";

const imports = (areas) => areas.map(({ name, module }) => `import { ${name} } from "./${module}";\n`).join("");
const spreads = (areas) => areas.map(({ name }) => `    ...${name},\n`).join("");

/**
 * The two registries: where their areas are, which files are areas, and what each exports. A contracts file without
 * an `<area>Contracts` export is a module the areas share, such as their schemas; every routes file is an area.
 */
export const REGISTRIES = [
    {
        directory: "src/shared/contracts/app",
        isArea: (file) => file.endsWith(".ts") && !/(?:^index|\.generated|\.spec|\.test)\.ts$/.test(file),
        stem: (file) => file.slice(0, -".ts".length),
        exportSuffix: "Contracts",
        required: false,
        render: (areas) => `${HEADER}${imports(areas)}\nexport const appContracts = {\n${spreads(areas)}};\n`,
    },
    {
        directory: "src/api/app",
        isArea: (file) => file.endsWith(".routes.ts"),
        stem: (file) => file.slice(0, -".routes.ts".length),
        exportSuffix: "Routes",
        required: true,
        render: (areas) =>
            `${HEADER}import type { BoundRoute } from "@/api/bind";\n${imports(areas)}\n` +
            `export const appRoutes: BoundRoute[] = [\n${spreads(areas)}];\n`,
    },
];

/** The one `export const <name><suffix>` of an area file; `undefined` when it has none and needs none. */
export function exportOf(file, text, { exportSuffix, required }) {
    const names = [...text.matchAll(new RegExp(`^export const (\\w+${exportSuffix})\\b`, "gm"))].map(
        (match) => match[1],
    );
    if (names.length === 0 && !required) return undefined;
    if (names.length !== 1) {
        throw new Error(
            `${file} must export one const ending in ${exportSuffix}, its area's entry; it has ${names.length}.`,
        );
    }
    return names[0];
}

/**
 * The generated module of one registry from its area files (`{ file, text }`), by area name, so `operator` comes
 * before `operator-changes`: the order routes match in.
 */
export function renderRegistry(registry, files) {
    const areas = files
        .filter(({ file }) => registry.isArea(file))
        .map(({ file, text }) => ({
            stem: registry.stem(file),
            module: file.slice(0, -".ts".length),
            name: exportOf(file, text, registry),
        }))
        .filter(({ name }) => name !== undefined)
        .sort((a, b) => (a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0));
    return registry.render(areas);
}

/** Writes each registry under `root` whose content changed. */
export function writeRegistries(root) {
    for (const registry of REGISTRIES) {
        const directory = path.join(root, registry.directory);
        const files = readdirSync(directory)
            .filter(registry.isArea)
            .map((file) => ({ file, text: readFileSync(path.join(directory, file), "utf8") }));
        const output = path.join(directory, GENERATED);
        const content = renderRegistry(registry, files);
        if (!existsSync(output) || readFileSync(output, "utf8") !== content) writeFileSync(output, content);
    }
}

if (import.meta.main) {
    writeRegistries(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
}
