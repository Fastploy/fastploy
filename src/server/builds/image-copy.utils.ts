import { setTimeout as delay } from "node:timers/promises";
import { resolveImageReference } from "@/shared/utils/registry-host.utils";
import type { ImageReader } from "../adapters/container-registry.adapter";
import type { RegistryApiAdapter } from "../adapters/registry-api.adapter";

type Descriptor = { mediaType?: string; digest: string };
type Manifest = { mediaType?: string; config?: Descriptor; layers?: Descriptor[]; manifests?: Descriptor[] };

/** A connection cut halfway loses its layer: the registry takes no upload up again, so the layer is sent whole. */
const BLOB_TRIES = 3;
const BLOB_RETRY_MS = 2_000;

/**
 * Garbage collection deletes manifests no tag names (`--delete-untagged`), and a digest's tag never moves to another
 * image.
 */
export const copyTag = (digest: string) => digest.replace(":", "-");

/**
 * Exactly: the same manifests with the same digests. An index's manifests go first, and each manifest's blobs before
 * it, since the registry takes a manifest only once it holds what it names.
 */
export async function copyImageInto(
    target: RegistryApiAdapter,
    repository: string,
    source: ImageReader,
    image: string,
) {
    const { digest } = resolveImageReference(image);
    if (!digest) throw new Error(`${image} is not pinned to a digest.`);
    const tag = copyTag(digest);
    if (await target.has(repository, "manifests", tag)) return;
    await copyManifest(target, repository, source, digest, tag);
}

async function copyManifest(
    target: RegistryApiAdapter,
    repository: string,
    source: ImageReader,
    digest: string,
    reference: string,
) {
    const { bytes, contentType } = await source.manifest(digest);
    const manifest = JSON.parse(bytes.toString("utf8")) as Manifest;
    const mediaType = manifest.mediaType ?? contentType;
    if (!mediaType) throw new Error(`The image ${digest} names no media type.`);
    for (const child of manifest.manifests ?? []) {
        if (!(await target.has(repository, "manifests", child.digest)))
            await copyManifest(target, repository, source, child.digest, child.digest);
    }
    for (const { digest: blob } of [...(manifest.config ? [manifest.config] : []), ...(manifest.layers ?? [])]) {
        if (!(await target.has(repository, "blobs", blob)))
            await copyBlob(target, repository, source, blob);
    }
    await target.putManifest(repository, reference, mediaType, bytes);
}

async function copyBlob(target: RegistryApiAdapter, repository: string, source: ImageReader, digest: string) {
    for (let tries = 1; ; tries++) {
        try {
            return await target.uploadBlob(repository, digest, await source.blob(digest));
        } catch (error) {
            if (tries === BLOB_TRIES) throw error;
            await delay(BLOB_RETRY_MS);
        }
    }
}
