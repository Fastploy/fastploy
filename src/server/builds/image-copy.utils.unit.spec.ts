import { createHash } from "node:crypto";
import { ReadableStream } from "node:stream/web";
import { memoryRegistry } from "@/__tests__/memory-registry.utils";
import type { ImageReader } from "../adapters/container-registry.adapter";
import { RegistryApiAdapter } from "../adapters/registry-api.adapter";
import { copyImageInto, copyTag } from "./image-copy.utils";

const BASE = "http://10.0.0.5:8443/server/server-1/agent/v1/system/registry/";
const REPOSITORY = "fastploy/postgres";
const digestOf = (content: string) => `sha256:${createHash("sha256").update(content).digest("hex")}`;
const descriptor = (mediaType: string, content: string) => ({
    mediaType,
    digest: digestOf(content),
    size: Buffer.byteLength(content),
});

/** An index of two platforms whose manifests share a layer, as a multi-platform base image is. */
function release() {
    const shared = "shared layer";
    const platforms = ["amd64", "arm64"].map((architecture) => {
        const config = JSON.stringify({ architecture, os: "linux" });
        const layer = `${architecture} layer`;
        const manifest = JSON.stringify({
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            config: descriptor("application/vnd.oci.image.config.v1+json", config),
            layers: [shared, layer].map((content) =>
                descriptor("application/vnd.oci.image.layer.v1.tar+gzip", content),
            ),
        });
        return { config, layer, manifest };
    });
    const index = JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: platforms.map(({ manifest }) => descriptor("application/vnd.oci.image.manifest.v1+json", manifest)),
    });
    const contents = [index, shared, ...platforms.flatMap(({ config, layer, manifest }) => [config, layer, manifest])];
    return { index, contents: new Map(contents.map((content) => [digestOf(content), content])) };
}

function readerOf(contents: Map<string, string>) {
    const asked: string[] = [];
    const reader: ImageReader = {
        async manifest(digest) {
            asked.push(digest);
            return { bytes: Buffer.from(contents.get(digest) ?? ""), contentType: "application/json" };
        },
        async blob(digest) {
            asked.push(digest);
            const content = contents.get(digest) ?? "";
            return new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new Uint8Array(Buffer.from(content)));
                    controller.close();
                },
            });
        },
    };
    return { reader, asked };
}

/** The Compute's registry in memory, behind the Agent's agent:80/v1/system/registry/. */
function computeRegistry() {
    const registry = memoryRegistry();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const body = init?.body as ReadableStream<Uint8Array> | Buffer | undefined;
        const chunks: Uint8Array[] = [];
        if (body instanceof ReadableStream) for await (const chunk of body) chunks.push(chunk);
        else if (body) chunks.push(body);
        return registry.route({
            method: init?.method ?? "GET",
            path: String(input).slice(BASE.length),
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: Buffer.concat(chunks),
        });
    });
    const target = new RegistryApiAdapter({ url: BASE, gatewayKey: "gateway-key", adminAuthorization: "admin" });
    return { registry, target };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("copying an image into the Compute's registry", () => {
    it("copies an index, its manifests and their blobs exactly, each blob once, under its digest's tag", async () => {
        const { index, contents } = release();
        const { registry, target } = computeRegistry();
        const { reader, asked } = readerOf(contents);
        const image = `ghcr.io/fastploy/postgres:18.7@${digestOf(index)}`;

        await copyImageInto(target, REPOSITORY, reader, image);

        expect(copyTag(digestOf(index))).toBe(digestOf(index).replace("sha256:", "sha256-"));
        expect(registry.references(REPOSITORY)).toEqual(
            expect.arrayContaining([copyTag(digestOf(index)), digestOf(index)]),
        );
        const [stored] = await target.getManifestWithDigest(REPOSITORY, copyTag(digestOf(index)));
        expect(stored).toBe(digestOf(index));
        // The shared layer is held once the first platform is copied, so it is read once.
        expect(asked.filter((digest) => digest === digestOf("shared layer"))).toHaveLength(1);
        expect(new Set(asked)).toEqual(new Set(contents.keys()));

        asked.length = 0;
        await copyImageInto(target, REPOSITORY, reader, image);
        expect(asked).toEqual([]);
    });

    it("refuses an image not pinned to a digest", async () => {
        const { target } = computeRegistry();
        await expect(
            copyImageInto(target, REPOSITORY, readerOf(new Map()).reader, "ghcr.io/fastploy/postgres:18"),
        ).rejects.toThrow("is not pinned to a digest");
    });

    it("fails when a blob's content is not what its digest says, as the registry refuses it", async () => {
        const { index, contents } = release();
        contents.set(digestOf("shared layer"), "tampered");
        const { target } = computeRegistry();
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        const copy = copyImageInto(target, REPOSITORY, readerOf(contents).reader, `ghcr.io/x@${digestOf(index)}`);
        const refused = expect(copy).rejects.toThrow("The registry answered 400");
        await vi.runAllTimersAsync();
        await refused;
    });

    it("sends a layer whose transfer was cut again, and only that layer", async () => {
        const { index, contents } = release();
        const { registry, target } = computeRegistry();
        const { reader, asked } = readerOf(contents);
        const whole = reader.blob;
        let cuts = 0;
        reader.blob = async (digest) => {
            if (digest !== digestOf("amd64 layer") || cuts === 2) return whole(digest);
            cuts += 1;
            return new ReadableStream<Uint8Array>({
                pull: (controller) => controller.error(new TypeError("terminated")),
            });
        };
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        const copy = copyImageInto(target, REPOSITORY, reader, `ghcr.io/x@${digestOf(index)}`);
        const copied = expect(copy).resolves.toBeUndefined();
        await vi.runAllTimersAsync();
        await copied;

        expect(cuts).toBe(2);
        expect(registry.references(REPOSITORY)).toContain(copyTag(digestOf(index)));
        expect(asked).toHaveLength(new Set(asked).size);
    });
});
