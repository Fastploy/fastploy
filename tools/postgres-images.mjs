#!/usr/bin/env node
/**
 * The PostgreSQL images a release ships, as FP_POSTGRES_IMAGES names them: `<major>` for each
 * base in infra/app-postgres/<major> and `<major>/<extension>` for each extension of
 * src/shared/postgres/postgres-extensions.json, with the docker-bake.hcl target that builds each.
 *
 *   node tools/postgres-images.mjs BAKE_METADATA   prints FP_POSTGRES_IMAGES=… from `docker buildx bake --metadata-file`
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY = "ghcr.io/fastploy/postgres";

/** Every image's key and bake target, the bases first. */
export function postgresImages(root = ROOT) {
    const majors = readdirSync(path.join(root, "infra/app-postgres")).filter((name) => /^\d+$/.test(name));
    const { extensions } = JSON.parse(
        readFileSync(path.join(root, "src/shared/postgres/postgres-extensions.json"), "utf8"),
    );
    return majors.flatMap((major) => [
        { key: major, target: `postgres-${major}` },
        ...extensions.map(({ name }) => ({
            key: `${major}/${name}`,
            target: `postgres-${major}-${name.replaceAll("_", "-")}`,
        })),
    ]);
}

/** FP_POSTGRES_IMAGES with every image at `digestOf(target)`. */
export function postgresImagesValue(digestOf, repository = REPOSITORY, root = ROOT) {
    return postgresImages(root)
        .map(({ key, target }) => `${key}=${repository}@${digestOf(target)}`)
        .join(",");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [metadataFile] = process.argv.slice(2);
    if (!metadataFile) {
        console.error("Usage: postgres-images.mjs BAKE_METADATA");
        process.exit(2);
    }
    const metadata = JSON.parse(readFileSync(metadataFile, "utf8"));
    const value = postgresImagesValue((target) => {
        const digest = metadata[target]?.["containerimage.digest"];
        if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? ""))
            throw new Error(`The bake metadata has no digest for ${target}.`);
        return digest;
    });
    console.log(`FP_POSTGRES_IMAGES=${value}`);
}
