import { createHash, createHmac } from "node:crypto";
import { TransformStream } from "node:stream/web";
import { fakeAbortTimeouts } from "@/__tests__/abort-timeout.utils";
import { RegistryApiAdapter, RegistryNotReadyError } from "./registry-api.adapter";

/** A request as the registry Server's Agent receives it: its path under agent:80/v1/system/registry/. */
type SentRequest = { path: string; method?: string; body?: unknown; headers?: Record<string, string> };

const BASE = "http://10.0.0.5:8443/server/server-1/agent/v1/system/registry/";
const send = vi.fn<(request: SentRequest) => Promise<Response>>();

/** The control plane signs in as admin, with the HMAC of `admin` under the Compute's registry key. */
const adminAuthorization = `Basic ${Buffer.from(
    `admin:${createHmac("sha256", "registry-key").update("admin").digest("base64url")}`,
).toString("base64")}`;

const ENDPOINT = { url: BASE, gatewayKey: "gateway-key", adminAuthorization: "" };

beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
        return send({
            path: String(input).slice(BASE.length),
            method: init?.method,
            body: init?.body,
            headers,
        });
    });
    ENDPOINT.adminAuthorization = adminAuthorization;
});
afterEach(() => vi.restoreAllMocks());

describe("RegistryApiAdapter", () => {
    beforeEach(() => vi.clearAllMocks());

    it("asks the registry Server's Agent, with the gateway key and the registry's admin credential", async () => {
        send.mockResolvedValue(new Response(JSON.stringify({ repositories: ["app"] }), { status: 200 }));

        await expect(new RegistryApiAdapter(ENDPOINT).getAllImages()).resolves.toEqual(["app"]);
        expect(send).toHaveBeenCalledWith({
            path: "v2/_catalog",
            method: "GET",
            body: undefined,
            headers: { authorization: "Bearer gateway-key", "x-fastploy-registry-authorization": adminAuthorization },
        });
    });

    it("fails with the registry's answer when it refuses", async () => {
        send.mockResolvedValue(new Response('{"errors":[{"code":"DENIED"}]}', { status: 403 }));

        await expect(new RegistryApiAdapter(ENDPOINT).getManifestWithDigest("app", "latest")).rejects.toThrow(
            'The registry answered 403: {"errors":[{"code":"DENIED"}]}',
        );
    });

    it("tells a registry that is still starting from one that refuses", async () => {
        send.mockImplementation(async () => new Response("not ready", { status: 503 }));
        await expect(new RegistryApiAdapter(ENDPOINT).has("app", "manifests", "latest")).rejects.toThrow(
            RegistryNotReadyError,
        );
    });

    it("follows the catalog's next pages, which Distribution names with a relative Link", async () => {
        const first = Array.from({ length: 100 }, (_, index) => `app-${String(index).padStart(3, "0")}`);
        send.mockResolvedValueOnce(
            new Response(JSON.stringify({ repositories: first }), {
                headers: { link: '</v2/_catalog?last=app-099&n=100>; rel="next"' },
            }),
        ).mockResolvedValueOnce(new Response(JSON.stringify({ repositories: ["app-100"] })));

        const repositories = await new RegistryApiAdapter(ENDPOINT).getAllImages();

        expect(repositories).toHaveLength(101);
        expect(repositories.at(-1)).toBe("app-100");
        expect(send.mock.calls.map(([request]) => request.path)).toEqual([
            "v2/_catalog",
            "v2/_catalog?last=app-099&n=100",
        ]);
    });

    it("lists a missing repository as having no tags", async () => {
        send.mockRejectedValue(new Error('Compute service request failed (404): {"errors":[{"code":"NAME_UNKNOWN"}]}'));
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        const tags = new RegistryApiAdapter(ENDPOINT).listTagsForImage("app-gone");
        await vi.runAllTimersAsync();
        vi.useRealTimers();

        await expect(tags).resolves.toEqual([]);
    });

    it("retries transient registry proxy failures", async () => {
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        send.mockRejectedValueOnce(new Error("Cannot parse content. No Content-Type defined.")).mockResolvedValue(
            new Response(JSON.stringify({ repositories: ["app"] }), { status: 200 }),
        );
        const adapter = new RegistryApiAdapter(ENDPOINT);

        const result = adapter.getAllImages();
        await vi.runAllTimersAsync();

        await expect(result).resolves.toEqual(["app"]);
        expect(send).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });

    it("requests OCI and Docker image and index media types when resolving a tag digest", async () => {
        send.mockResolvedValue(
            new Response(
                JSON.stringify({
                    schemaVersion: 2,
                    mediaType: "application/vnd.oci.image.manifest.v1+json",
                    config: {
                        mediaType: "application/vnd.oci.image.config.v1+json",
                        size: 123,
                        digest: "sha256:config",
                    },
                    layers: [],
                }),
                { headers: { "docker-content-digest": "sha256:manifest" } },
            ),
        );
        await expect(new RegistryApiAdapter(ENDPOINT).getManifestWithDigest("app", "latest")).resolves.toEqual([
            "sha256:manifest",
            expect.objectContaining({ mediaType: "application/vnd.oci.image.manifest.v1+json" }),
        ]);
        expect(send).toHaveBeenCalledWith({
            path: "v2/app/manifests/latest",
            method: "GET",
            body: undefined,
            headers: {
                authorization: "Bearer gateway-key",
                "x-fastploy-registry-authorization": adminAuthorization,
                accept: [
                    "application/vnd.oci.image.manifest.v1+json",
                    "application/vnd.oci.image.index.v1+json",
                    "application/vnd.docker.distribution.manifest.v2+json",
                    "application/vnd.docker.distribution.manifest.list.v2+json",
                ].join(", "),
            },
        });
    });

    it("deletes an index with the manifests it lists, so garbage collection can free their layers", async () => {
        const gone = new Error(
            'Compute service request failed (404): {"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown"}]}',
        );
        send.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    schemaVersion: 2,
                    mediaType: "application/vnd.oci.image.index.v1+json",
                    manifests: [
                        {
                            mediaType: "application/vnd.oci.image.manifest.v1+json",
                            size: 456,
                            digest: "sha256:amd64",
                        },
                        {
                            mediaType: "application/vnd.oci.image.manifest.v1+json",
                            size: 80,
                            digest: "sha256:attest",
                        },
                    ],
                }),
                { headers: { "docker-content-digest": "sha256:index" } },
            ),
        )
            .mockResolvedValueOnce(new Response(null, { status: 202 }))
            .mockResolvedValueOnce(new Response(null, { status: 202 }))
            .mockResolvedValueOnce(new Response(null, { status: 202 }))
            // Another index of the same repository listed it too, and was deleted first.
            .mockRejectedValueOnce(gone);
        await expect(new RegistryApiAdapter(ENDPOINT).deleteImages("app", ["multiarch"])).resolves.toBe(0);
        const deleted = send.mock.calls
            .filter(([request]) => request.method === "DELETE")
            .map(([request]) => request.path);
        expect(deleted).toEqual([
            "v2/app/manifests/multiarch",
            "v2/app/manifests/sha256:index",
            "v2/app/manifests/sha256:amd64",
            "v2/app/manifests/sha256:attest",
        ]);
    });

    it("never deletes a manifest a kept tag still needs", async () => {
        const index = (digest: string, ...children: string[]) =>
            new Response(
                JSON.stringify({
                    schemaVersion: 2,
                    mediaType: "application/vnd.oci.image.index.v1+json",
                    manifests: children.map((child) => ({
                        mediaType: "application/vnd.oci.image.manifest.v1+json",
                        size: 1,
                        digest: child,
                    })),
                }),
                { headers: { "docker-content-digest": digest } },
            );
        const paths: Record<string, () => Response> = {
            "v2/app/manifests/build-new": () => index("sha256:new", "sha256:amd64-same"),
            // A second build of the same commit: another index of the same platform manifest.
            "v2/app/manifests/build-old": () => index("sha256:old", "sha256:amd64-same", "sha256:attest-old"),
            // The same image under two tags.
            "v2/app/manifests/build-copy": () => index("sha256:new", "sha256:amd64-same"),
        };
        send.mockImplementation(async (request) =>
            request.method === "DELETE" ? new Response(null, { status: 202 }) : paths[request.path](),
        );

        await new RegistryApiAdapter(ENDPOINT).deleteImages("app", ["build-old", "build-copy"], ["build-new"]);

        const deleted = send.mock.calls
            .filter(([request]) => request.method === "DELETE")
            .map(([request]) => request.path);
        // Each tag goes first, since deleting a manifest reads every tag left; the kept image stays under its own.
        expect(deleted).toEqual([
            "v2/app/manifests/build-old",
            "v2/app/manifests/build-copy",
            "v2/app/manifests/sha256:old",
            "v2/app/manifests/sha256:attest-old",
        ]);
    });

    it("counts a tag whose image is already gone as deleted, and still fails on other errors", async () => {
        const unknown = (tag: string) =>
            new Error(
                `Compute service request failed (404): {"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown","detail":"unknown tag=${tag}"}]}`,
            );
        send.mockRejectedValueOnce(unknown("build-2")).mockRejectedValueOnce(
            new Error("Compute service request failed (503): unavailable"),
        );
        const adapter = new RegistryApiAdapter(ENDPOINT);

        await expect(adapter.deleteImages("app", ["build-2"])).resolves.toBe(0);
        await expect(adapter.deleteImages("app", ["build-3"])).rejects.toThrow("(503)");
        expect(send).toHaveBeenCalledTimes(2);
    });
});

describe("RegistryApiAdapter.uploadBlob", () => {
    const MINUTE = 60_000;
    const LOCATION = { location: "/v2/app/blobs/uploads/1?_state=1" };

    /** A registry that takes an upload's chunks as they come, and answers once it has the last. */
    function takeUploads() {
        vi.mocked(globalThis.fetch).mockImplementation(async (_input, init = {}) => {
            if (init.method === "POST") return new Response(null, { status: 202, headers: LOCATION });
            if (init.method === "PUT") return new Response(null, { status: 201 });
            const aborted = new Promise<never>((_, reject) =>
                init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
            );
            const reader = (init.body as unknown as ReadableStream<Uint8Array>).getReader();
            while (!(await Promise.race([reader.read(), aborted])).done);
            return new Response(null, { status: 202, headers: LOCATION });
        });
    }

    /** Uploads a layer that brings a chunk every minute, for `minutes`, and answers its stream, which has not ended. */
    async function uploadFor(minutes: number) {
        const layer = new TransformStream<Uint8Array, Uint8Array>();
        const source = layer.writable.getWriter();
        const upload = new RegistryApiAdapter(ENDPOINT).uploadBlob("app", "sha256:layer", layer.readable);
        const outcome = upload.then(
            () => "uploaded",
            (error: Error) => error.message,
        );
        for (let minute = 0; minute < minutes; minute++) {
            void source.write(new Uint8Array(1)).catch(() => undefined);
            await vi.advanceTimersByTimeAsync(MINUTE);
        }
        return { source, outcome };
    }

    beforeEach(() => {
        fakeAbortTimeouts();
        takeUploads();
    });
    afterEach(() => void vi.useRealTimers());

    it("uploads a layer however long it takes while its bytes keep moving", async () => {
        const { source, outcome } = await uploadFor(180);
        void source.close().catch(() => undefined);
        expect(await outcome).toBe("uploaded");
    });

    it("gives an upload up once no byte moved for five minutes", async () => {
        const { outcome } = await uploadFor(20);
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(await outcome).toBe("The layer's upload stood still for 5 minutes.");
    });
});

describe("RegistryApiAdapter.copyImage", () => {
    const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
    const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
    const digestOf = (bytes: string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    type Repository = { manifests: Map<string, { bytes: string; mediaType: string }>; blobs: Set<string> };
    let repositories: Map<string, Repository>;
    let mountable: boolean;
    const repository = (name: string) => {
        const existing = repositories.get(name) ?? { manifests: new Map(), blobs: new Set<string>() };
        repositories.set(name, existing);
        return existing;
    };
    const tags = (name: string) => [...repository(name).manifests.keys()].filter((key) => !key.startsWith("sha256:"));
    /** Stores a manifest by digest, and by tag when given; indented, so serializing it again changes its digest. */
    const push = (name: string, mediaType: string, manifest: object, tag?: string) => {
        const bytes = JSON.stringify({ schemaVersion: 2, mediaType, ...manifest }, null, 3);
        const digest = digestOf(bytes);
        for (const reference of [digest, ...(tag ? [tag] : [])])
            repository(name).manifests.set(reference, { bytes, mediaType });
        return { mediaType, size: bytes.length, digest };
    };
    const blob = (name: string, digest: string) => {
        repository(name).blobs.add(digest);
        return { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: 10, digest };
    };
    const missing = (code: string, status = 400) =>
        new Error(`Compute service request failed (${status}): {"errors":[{"code":"${code}"}]}`);

    function mount(name: string, url: URL) {
        const [digest, from] = [url.searchParams.get("mount") ?? "", url.searchParams.get("from") ?? ""];
        if (!mountable || !repository(from).blobs.has(digest)) return new Response(null, { status: 202 });
        repository(name).blobs.add(digest);
        return new Response(null, { status: 201 });
    }

    /** Distribution refuses a manifest until the repository has every blob and manifest it references. */
    function putManifest(name: string, reference: string, body: ArrayBuffer, mediaType: string) {
        const bytes = new TextDecoder().decode(body);
        const manifest = JSON.parse(bytes) as {
            config?: { digest: string };
            layers?: { digest: string }[];
            manifests?: { digest: string }[];
        };
        const target = repository(name);
        const blobs = [...(manifest.config ? [manifest.config] : []), ...(manifest.layers ?? [])];
        if (blobs.some(({ digest }) => !target.blobs.has(digest))) throw missing("BLOB_UNKNOWN");
        if ((manifest.manifests ?? []).some(({ digest }) => !target.manifests.has(digest)))
            throw missing("MANIFEST_BLOB_UNKNOWN");
        for (const key of new Set([reference, digestOf(bytes)])) target.manifests.set(key, { bytes, mediaType });
        return new Response(null, { status: 201, headers: { "docker-content-digest": digestOf(bytes) } });
    }

    function serve(request: SentRequest) {
        const url = new URL(request.path, "http://registry/");
        const [, name, kind, reference] =
            url.pathname.match(/^\/v2\/([^/]+)\/(manifests|blobs\/uploads)\/?(.*)$/) ?? [];
        if (kind === "blobs/uploads") return mount(name, url);
        if (request.method === "PUT")
            return putManifest(name, reference, request.body as ArrayBuffer, request.headers?.["content-type"] ?? "");
        const found = repositories.get(name)?.manifests.get(reference);
        if (!found) throw missing("MANIFEST_UNKNOWN", 404);
        return new Response(found.bytes, {
            headers: { "content-type": found.mediaType, "docker-content-digest": digestOf(found.bytes) },
        });
    }

    beforeEach(() => {
        vi.clearAllMocks();
        repositories = new Map();
        mountable = true;
        send.mockImplementation(async (request) => serve(request));
    });

    /** A BuildKit image: an index of one platform's manifest and its attestation, each with a config and layers. */
    function seedStagingImage() {
        const amd64 = push("app-staging", OCI_MANIFEST, {
            config: blob("app-staging", "sha256:config-amd64"),
            layers: [blob("app-staging", "sha256:layer-1"), blob("app-staging", "sha256:layer-2")],
        });
        const attestation = push("app-staging", OCI_MANIFEST, {
            config: blob("app-staging", "sha256:config-attest"),
            layers: [blob("app-staging", "sha256:in-toto")],
            annotations: { "vnd.docker.reference.type": "attestation-manifest" },
        });
        return push("app-staging", OCI_INDEX, { manifests: [amd64, attestation] }, "build-staging");
    }

    it("copies an index with every manifest it lists, byte for byte, by mounting their blobs", async () => {
        const index = seedStagingImage();

        await new RegistryApiAdapter(ENDPOINT).copyImage("app-staging", index.digest, "app-prod", "build-prod");

        const [production, staging] = [repository("app-prod"), repository("app-staging")];
        expect(production.manifests.get("build-prod")).toEqual(staging.manifests.get("build-staging"));
        expect(digestOf(production.manifests.get("build-prod")?.bytes ?? "")).toBe(index.digest);
        for (const [reference, manifest] of staging.manifests)
            if (reference.startsWith("sha256:")) expect(production.manifests.get(reference)).toEqual(manifest);
        expect([...production.blobs].sort()).toEqual([...staging.blobs].sort());
        // Only the copy's tag is new: the source keeps its own and gains nothing.
        expect(tags("app-prod")).toEqual(["build-prod"]);
        expect(tags("app-staging")).toEqual(["build-staging"]);
        const puts = send.mock.calls.filter(([request]) => request.method === "PUT").map(([request]) => request.path);
        expect(puts.at(-1)).toBe("v2/app-prod/manifests/build-prod");
    });

    it("copies a single-platform image", async () => {
        const config = blob("app-staging", "sha256:config");
        const { digest } = push("app-staging", OCI_MANIFEST, { config, layers: [] }, "build-1");

        await new RegistryApiAdapter(ENDPOINT).copyImage("app-staging", digest, "app-prod", "build-2");

        expect(repository("app-prod").manifests.get("build-2")).toEqual(
            repository("app-staging").manifests.get("build-1"),
        );
        expect(repository("app-prod").blobs).toEqual(new Set(["sha256:config"]));
    });

    it("fails, tagging nothing, when the registry cannot mount a blob", async () => {
        const { digest } = seedStagingImage();
        mountable = false;

        await expect(
            new RegistryApiAdapter(ENDPOINT).copyImage("app-staging", digest, "app-prod", "build-prod"),
        ).rejects.toThrow("could not mount blob");
        expect(tags("app-prod")).toEqual([]);
    });

    it("fails when the registry names no media type for a manifest", async () => {
        const manifest = JSON.stringify({ schemaVersion: 2 });
        // A body of bytes comes without a Content-Type.
        send.mockResolvedValue(new Response(new TextEncoder().encode(manifest)));

        await expect(
            new RegistryApiAdapter(ENDPOINT).copyImage("app-staging", digestOf(manifest), "app-prod", "build-2"),
        ).rejects.toThrow("no media type");
    });

    it("copies nothing when the registry answers with another image than the digest names", async () => {
        const { digest } = push("app-staging", OCI_MANIFEST, { layers: [] });
        repository("app-staging").manifests.set(digest, { bytes: '{"layers":[]}', mediaType: OCI_MANIFEST });

        await expect(
            new RegistryApiAdapter(ENDPOINT).copyImage("app-staging", digest, "app-prod", "build-2"),
        ).rejects.toThrow(`another image than ${digest}`);
        expect(tags("app-prod")).toEqual([]);
    });

    it("copies what an index lists twice once, and refuses an index that lists another", async () => {
        const config = blob("app-staging", "sha256:config");
        const image = push("app-staging", OCI_MANIFEST, { config, layers: [config, config] });
        const index = push("app-staging", OCI_INDEX, { manifests: [image, image, image] });
        const nested = push("app-staging", OCI_INDEX, { manifests: [index] });
        const registry = new RegistryApiAdapter(ENDPOINT);

        await registry.copyImage("app-staging", index.digest, "app-prod", "build-2");
        const writes = send.mock.calls.map(([{ method }]) => method).filter((method) => method && method !== "GET");
        expect(writes.sort()).toEqual(["POST", "PUT", "PUT"]);

        await expect(registry.copyImage("app-staging", nested.digest, "app-prod", "build-3")).rejects.toThrow(
            "The image's index lists another index.",
        );
        expect(tags("app-prod")).toEqual(["build-2"]);
    });

    it("stops reading a manifest larger than a registry takes", async () => {
        const chunk = new Uint8Array(1024 * 1024);
        let sent = 0;
        const endless = new ReadableStream<Uint8Array>({
            pull(controller) {
                sent += 1;
                controller.enqueue(chunk);
            },
        });
        send.mockResolvedValue(new Response(endless, { headers: { "content-type": OCI_MANIFEST } }));

        await expect(
            new RegistryApiAdapter(ENDPOINT).copyImage("app-staging", `sha256:${"a".repeat(64)}`, "app-prod", "b"),
        ).rejects.toThrow("The registry sent a larger answer than Fastploy reads.");
        expect(sent).toBeLessThan(16);
    });
});
