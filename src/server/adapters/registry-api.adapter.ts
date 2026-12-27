import { createHash } from "node:crypto";
import { type ReadableStream, TransformStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { bytesWithin } from "../utils/limited-body.utils";

const REGISTRY_CONCURRENCY = 4;
/** One registry request; a manifest or a blob mount answers in well under a second. */
const REQUEST_TIMEOUT_MS = 60_000;
/**
 * How long a layer's upload may go without taking another byte. Its whole time has no limit: a large layer takes hours
 * on a slow link. It also covers the answer after the last byte, which the registry gives once its storage holds all.
 */
const UPLOAD_STALL_MS = 5 * 60_000;
/** The registry takes manifests of up to 4 MiB; a page of names is smaller. A build decides what its manifest holds. */
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
/** A refusal's reason is a sentence or two. */
const MAX_REFUSAL_BYTES = 8 * 1024;
/** The header the Agent's auth proxy reads the admin credential from; the gateway keeps `Authorization` for itself. */
const REGISTRY_ADMIN_HEADER = "x-fastploy-registry-authorization";
export const MANIFEST_ACCEPT = [
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");

const sha256 = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const digestsOf = (listed: { digest: string }[] = []) => [...new Set(listed.map(({ digest }) => digest))];

async function documentOf(response: Response) {
    const body = await bytesWithin(response, MAX_DOCUMENT_BYTES);
    if (!body) throw new Error("The registry sent a larger answer than Fastploy reads.");
    return body;
}

interface OCIManifest {
    schemaVersion: number;
    mediaType: string;
    config?: { mediaType: string; size: number; digest: string };
    layers?: Array<{ mediaType: string; size: number; digest: string }>;
    manifests?: Array<{ mediaType: string; size: number; digest: string }>;
    annotations?: Record<string, string>;
}

/**
 * Deleting a manifest removes every tag that names it, and two indexes can list the same platform manifest,
 * so a manifest listed a moment before can already be gone, such as a second build of the same commit.
 */
function unlessGone(error: unknown): undefined {
    if (String(error).includes("MANIFEST_UNKNOWN")) return undefined;
    throw error;
}

/**
 * The next page a catalog's `Link: </v2/_catalog?last=web&n=100>; rel="next"` names, as a path under the registry.
 * Distribution answers 100 repositories at a time unless asked for more.
 */
function nextPage(link: string | null) {
    const target = link?.match(/<([^>]+)>\s*;\s*rel="?next"?/)?.[1];
    if (!target) return undefined;
    const url = new URL(target, "http://registry");
    return `${url.pathname.replace(/^\/+/, "")}${url.search}`;
}

/**
 * An upload's next URL as a path under the registry: Distribution names it relative to its root (`relativeurls`), as
 * `/v2/<repository>/blobs/uploads/<id>?_state=…`.
 */
function uploadPath(location: string | null) {
    if (!location) throw new Error("The registry named no upload location.");
    const url = new URL(location, "http://registry/");
    if (!url.pathname.startsWith("/v2/")) throw new Error(`The registry named an unexpected upload location.`);
    return `${url.pathname.slice(1)}${url.search}`;
}

/** `content` as it is, with a signal that aborts once `ms` pass without a chunk taken from it, until `stop`. */
function watchStalls(content: ReadableStream<Uint8Array>, ms: number) {
    const stalled = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => clearTimeout(timer);
    const restart = () => {
        stop();
        timer = setTimeout(
            () => stalled.abort(new Error(`The layer's upload stood still for ${ms / 60_000} minutes.`)),
            ms,
        );
    };
    restart();
    const watched = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            restart();
            controller.enqueue(chunk);
        },
    });
    return { body: content.pipeThrough(watched), signal: stalled.signal, stop };
}

/**
 * Where the control plane reaches a Compute's registry: agent:80/v1/system/registry/ on the registry's
 * Server, through the gateway holding its session, with the gateway key and the registry's admin credential.
 */
type RegistryEndpoint = { url: string; gatewayKey: string; adminAuthorization: string };

/** The Agent answers 503 while the registry starts or has lost its storage; the same request works later. */
export class RegistryNotReadyError extends Error {
    constructor() {
        super("The registry is not ready.");
        this.name = RegistryNotReadyError.name;
    }
}

export class RegistryApiAdapter {
    constructor(private readonly endpoint: RegistryEndpoint) {}

    private async send(input: {
        path: string;
        method?: "GET" | "HEAD" | "POST" | "PATCH" | "PUT" | "DELETE";
        accept?: string;
        contentType?: string;
        body?: ArrayBuffer | Buffer | ReadableStream<Uint8Array>;
        signal?: AbortSignal;
    }) {
        const response = await fetch(`${this.endpoint.url}${input.path}`, {
            method: input.method ?? "GET",
            redirect: "error",
            signal: input.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            // A stream goes as it is read, never held whole.
            ...(input.body ? { body: input.body, duplex: "half" } : {}),
            headers: {
                authorization: `Bearer ${this.endpoint.gatewayKey}`,
                [REGISTRY_ADMIN_HEADER]: this.endpoint.adminAuthorization,
                ...(input.accept ? { accept: input.accept } : {}),
                ...(input.contentType ? { "content-type": input.contentType } : {}),
            },
        } as RequestInit);
        if (response.status === 503) throw new RegistryNotReadyError();
        return response;
    }

    private async request(input: Parameters<RegistryApiAdapter["send"]>[0]) {
        const response = await this.send(input);
        if (response.ok) return response;
        const reason = (await bytesWithin(response, MAX_REFUSAL_BYTES))?.toString("utf8") ?? "";
        throw new Error(`The registry answered ${response.status}: ${reason}`);
    }

    async has(repository: string, kind: "manifests" | "blobs", reference: string) {
        return (await this.find(repository, kind, reference)) !== undefined;
    }

    /** The digest of the image a tag names. */
    async digestOf(repository: string, tag: string) {
        return (await this.find(repository, "manifests", tag))?.headers.get("docker-content-digest") ?? undefined;
    }

    private async find(repository: string, kind: "manifests" | "blobs", reference: string) {
        const response = await this.send({
            path: `v2/${repository}/${kind}/${reference}`,
            method: "HEAD",
            ...(kind === "manifests" ? { accept: MANIFEST_ACCEPT } : {}),
        });
        if (response.status === 404) return undefined;
        if (!response.ok) throw new Error(`The registry answered ${response.status}.`);
        return response;
    }

    /**
     * Uploads a blob as `docker push` does: an upload session, its content streamed in one PATCH, then the digest,
     * which the registry checks before it keeps the blob.
     */
    async uploadBlob(repository: string, digest: string, content: ReadableStream<Uint8Array>) {
        const started = await this.request({ path: `v2/${repository}/blobs/uploads/`, method: "POST" });
        const { body, signal, stop } = watchStalls(content, UPLOAD_STALL_MS);
        const sent = await this.request({
            path: uploadPath(started.headers.get("location")),
            method: "PATCH",
            contentType: "application/octet-stream",
            body,
            signal,
        }).finally(stop);
        const done = new URL(uploadPath(sent.headers.get("location")), "http://registry/");
        done.searchParams.set("digest", digest);
        await this.request({ path: `${done.pathname.slice(1)}${done.search}`, method: "PUT" });
    }

    /** Stores a manifest's exact bytes under a tag or its digest; what it names must be in the repository already. */
    async putManifest(repository: string, reference: string, mediaType: string, bytes: Buffer) {
        await this.request({
            path: `v2/${repository}/manifests/${reference}`,
            method: "PUT",
            contentType: mediaType,
            body: bytes,
        });
    }

    async getAllImages() {
        const repositories: string[] = [];
        let path: string | undefined = "v2/_catalog";
        while (path) {
            const page: { body: { repositories?: string[] }; next?: string } = await this.getJson(path);
            repositories.push(...(page.body.repositories ?? []));
            path = page.next;
        }
        return repositories;
    }

    /** Asked for no page size, Distribution lists them all. */
    async listTagsForImage(imageName: string) {
        try {
            const { body } = await this.getJson<{ tags?: string[] }>(`v2/${imageName}/tags/list`);
            return body.tags ?? [];
        } catch (error) {
            if (String(error).includes("NAME_UNKNOWN")) return [];
            throw error;
        }
    }

    async getManifestWithDigest(repository: string, tag: string) {
        const response = await this.request({ path: `v2/${repository}/manifests/${tag}`, accept: MANIFEST_ACCEPT });
        const digest = response.headers.get("docker-content-digest");
        if (!digest) throw new Error("Digest not found in registry response headers.");
        return [digest, this.parseJson<OCIManifest>(await documentOf(response))] as const;
    }

    /** Takes the name off an image; the image itself stays for every other tag that names it. */
    async removeTag(repository: string, tag: string) {
        await this.request({ path: `v2/${repository}/manifests/${tag}`, method: "DELETE" }).catch(unlessGone);
    }

    /**
     * Deletes these tags' images and returns the size of their layers, which stay until registry garbage
     * collection finds nothing that references them. An index goes with the manifests it lists, one per platform
     * plus BuildKit's attestations, or collection would keep all their layers. Nothing the `keep` references (tags
     * or digests) still need goes: two tags can name the same index, or indexes that list the same platform manifest, as a second build
     * of the same commit does, and deleting a manifest removes every tag that names it.
     */
    async deleteImages(repository: string, tags: string[], keep: string[] = []) {
        const kept = new Set(
            (
                await mapConcurrent(keep, REGISTRY_CONCURRENCY, (reference) =>
                    this.manifestDigests(repository, reference),
                )
            ).flat(),
        );
        const found = await mapConcurrent(tags, REGISTRY_CONCURRENCY, (tag) =>
            this.getManifestWithDigest(repository, tag).catch(unlessGone),
        );
        // Keyed by digest: two tags that name the same image delete and count it once.
        const images = new Map(found.flatMap((image) => (image && !kept.has(image[0]) ? [image] : [])));
        const digests = new Set(
            [...images].flatMap(([digest, manifest]) => [
                digest,
                ...(manifest.manifests ?? []).map((child) => child.digest),
            ]),
        );
        // Untagged first: deleting a manifest reads every tag the repository still holds.
        await mapConcurrent(
            tags.filter((_, index) => found[index]),
            REGISTRY_CONCURRENCY,
            (tag) => this.removeTag(repository, tag),
        );
        await mapConcurrent(
            [...digests].filter((digest) => !kept.has(digest)),
            REGISTRY_CONCURRENCY,
            (digest) =>
                this.request({ path: `v2/${repository}/manifests/${digest}`, method: "DELETE" }).catch(unlessGone),
        );
        return [...images.values()].reduce(
            (total, manifest) => total + (manifest.layers ?? []).reduce((sum, layer) => sum + (layer.size || 0), 0),
            0,
        );
    }

    private async manifestDigests(repository: string, reference: string) {
        const found = await this.getManifestWithDigest(repository, reference).catch(unlessGone);
        if (!found) return [];
        const [digest, manifest] = found;
        return [digest, ...(manifest.manifests ?? []).map((child) => child.digest)];
    }

    /**
     * Copies an image to another repository of this registry under a new tag, as it is: the same manifests with
     * the same digests, each checked against the digest asked for, so it runs exactly what the source ran. An index's
     * manifests (one per platform, plus BuildKit's attestations) go first, since the registry takes an index only once
     * it has what it lists; none of them is an index again, so the image bounds the work. Layers are mounted from the source repository, never downloaded: both repositories then name the same blobs, which
     * garbage collection keeps while any tagged manifest references them, so deleting either image or its App
     * leaves the other whole.
     */
    async copyImage(source: string, digest: string, target: string, targetReference: string) {
        const response = await this.request({ path: `v2/${source}/manifests/${digest}`, accept: MANIFEST_ACCEPT });
        const mediaType = response.headers.get("content-type");
        // The bytes as stored: re-serialized JSON would change the digest.
        const bytes = await documentOf(response);
        if (sha256(bytes) !== digest) throw new Error(`The registry sent another image than ${digest}.`);
        const manifest = this.parseJson<OCIManifest>(bytes);
        if (!mediaType) throw new Error("The registry named no media type for the image.");
        // A manifest is put under its digest, and only the image itself under a tag.
        if (manifest.manifests && targetReference === digest) throw new Error("The image's index lists another index.");
        await mapConcurrent(digestsOf(manifest.manifests), REGISTRY_CONCURRENCY, (child) =>
            this.copyImage(source, child, target, child),
        );
        const blobs = digestsOf([...(manifest.config ? [manifest.config] : []), ...(manifest.layers ?? [])]);
        await mapConcurrent(blobs, REGISTRY_CONCURRENCY, (blob) => this.mountBlob(source, target, blob));
        await this.request({
            path: `v2/${target}/manifests/${targetReference}`,
            method: "PUT",
            contentType: mediaType,
            body: bytes,
        });
    }

    /**
     * Links a blob of one repository into another. The registry answers 201 once mounted; 202 means it started an
     * upload instead, which the caller treats as a failed copy. Upload purging removes that unfinished upload.
     */
    private async mountBlob(source: string, target: string, digest: string) {
        const response = await this.request({
            path: `v2/${target}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(source)}`,
            method: "POST",
        });
        if (response.status !== 201) throw new Error(`The registry could not mount blob ${digest} from ${source}.`);
    }

    async deleteRepository(repository: string) {
        return this.deleteImages(repository, await this.listTagsForImage(repository));
    }

    private async getJson<T>(path: string): Promise<{ body: T; next?: string }> {
        let lastError: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                const response = await this.request({ path });
                const body = this.parseJson<T>(await documentOf(response));
                return { body, next: nextPage(response.headers.get("link")) };
            } catch (error) {
                lastError = error;
                if (attempt < 4) await delay(250 * (attempt + 1));
            }
        }
        throw lastError;
    }

    private parseJson<T>(data: Buffer): T {
        try {
            return JSON.parse(data.toString("utf8")) as T;
        } catch {
            throw new Error("Registry returned an invalid response.");
        }
    }
}
