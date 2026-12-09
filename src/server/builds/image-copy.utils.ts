import { resolveImageReference } from "@/shared/utils/registry-host.utils";
import type { ImageReader } from "../adapters/container-registry.adapter";
import type { RegistryApiAdapter } from "../adapters/registry-api.adapter";

type Descriptor = { mediaType?: string; digest: string };
type Manifest = { mediaType?: string; config?: Descriptor; layers?: Descriptor[]; manifests?: Descriptor[] };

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
            await target.uploadBlob(repository, blob, await source.blob(blob));
    }
    await target.putManifest(repository, reference, mediaType, bytes);
}
