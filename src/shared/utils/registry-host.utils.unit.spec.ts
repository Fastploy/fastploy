import * as fc from "fast-check";
import {
    findRegistryConnectionForImage,
    namesComputeRegistry,
    normalizeRegistryHost,
    pullConnectionForApp,
    registryConnectionCovers,
    registryHostForImage,
    resolveImageReference,
} from "./registry-host.utils";

it.each([
    ["ghcr.io/acme/server:v1", "ghcr.io"],
    ["registry.example.com:5000/acme/server", "registry.example.com:5000"],
    ["localhost:5000/server", "localhost:5000"],
    ["nginx:alpine", "docker.io"],
    ["acme/server", "docker.io"],
    ["index.docker.io/acme/server", "docker.io"],
])("reads the registry host of %s", (image, host) => {
    expect(registryHostForImage(image)).toBe(host);
});

it.each([
    ["https://ghcr.io/", "ghcr.io"],
    ["GHCR.IO", "ghcr.io"],
    ["registry-1.docker.io", "docker.io"],
    ["https://ghcr.io/Acme/", "ghcr.io/acme"],
    ["index.docker.io/acme", "docker.io/acme"],
])("compares %s written differently", (host, normalized) => {
    expect(normalizeRegistryHost(host)).toBe(normalized);
});

it.each([
    ["https://https://ghcr.io", "ghcr.io"],
    ["ghcr.io/ acme /", "ghcr.io/acme"],
    ["/ghcr.io//acme", "ghcr.io/acme"],
])("reads %j, which no one means to write, as the host it names", (host, normalized) => {
    expect(normalizeRegistryHost(host)).toBe(normalized);
});

it("normalizes a host once: normalizing again changes nothing", async () => {
    const piece = fc.constantFrom(
        "https://",
        "http://",
        "HTTP://",
        "/",
        " ",
        "ghcr.io",
        "Acme",
        "docker.io",
        "index.docker.io",
        ":5000",
        "\t",
    );
    const host = fc.oneof(
        fc.string(),
        fc.array(piece, { maxLength: 8 }).map((pieces) => pieces.join("")),
    );
    await fc.assert(
        fc.property(host, (value) => {
            const normalized = normalizeRegistryHost(value);
            expect(normalizeRegistryHost(normalized)).toBe(normalized);
        }),
    );
});

it.each([
    ["nginx", { registry: "docker.io", repository: "library/nginx", tag: "latest" }],
    ["acme/web:1.2", { registry: "docker.io", repository: "acme/web", tag: "1.2" }],
    ["ghcr.io/acme/web", { registry: "ghcr.io", repository: "acme/web", tag: "latest" }],
    [
        "registry.example.com:5000/team/api:v1@sha256:abc",
        { registry: "registry.example.com:5000", repository: "team/api", tag: "v1", digest: "sha256:abc" },
    ],
    ["localhost:5000/server", { registry: "localhost:5000", repository: "server", tag: "latest" }],
])("parses %s", (reference, parts) => {
    expect(resolveImageReference(reference)).toEqual(parts);
});

it("covers an image by host, and by namespace when the connection has one", () => {
    expect(registryConnectionCovers("ghcr.io", "ghcr.io/acme/web:1")).toBe(true);
    expect(registryConnectionCovers("ghcr.io/acme", "ghcr.io/acme/web:1")).toBe(true);
    expect(registryConnectionCovers("ghcr.io/acme", "ghcr.io/acme-corp/web:1")).toBe(false);
    expect(registryConnectionCovers("docker.io/library", "nginx")).toBe(true);
    expect(registryConnectionCovers("registry.test", "registry.test.attacker.test/image")).toBe(false);
});

describe("findRegistryConnectionForImage", () => {
    const connections = [
        { id: "hub", registryHost: "docker.io", createdAt: new Date("2026-01-03") },
        { id: "ghcr-new", registryHost: "https://ghcr.io/", createdAt: new Date("2026-01-02") },
        { id: "ghcr-old", registryHost: "ghcr.io", createdAt: new Date("2026-01-01") },
        { id: "ghcr-acme", registryHost: "ghcr.io/acme", createdAt: new Date("2026-01-04") },
    ];

    it("takes the most specific connection, then the oldest", () => {
        expect(findRegistryConnectionForImage(connections, "ghcr.io/acme/server:v1")?.id).toBe("ghcr-acme");
        expect(findRegistryConnectionForImage(connections, "ghcr.io/other/server:v1")?.id).toBe("ghcr-old");
        expect(findRegistryConnectionForImage(connections, "nginx:alpine")?.id).toBe("hub");
        expect(findRegistryConnectionForImage(connections, "quay.io/acme/server")).toBeUndefined();
        expect(findRegistryConnectionForImage(connections, "  ")).toBeUndefined();
    });

    it("picks the same connection whatever order they arrive in", () => {
        expect(findRegistryConnectionForImage([...connections].reverse(), "ghcr.io/other/x")?.id).toBe("ghcr-old");
    });
});

describe("pullConnectionForApp", () => {
    const connections = [
        { id: "ghcr", registryHost: "ghcr.io", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "chosen", registryHost: "ghcr.io", createdAt: "2026-02-01T00:00:00.000Z" },
    ];
    const image = { containerImageSource: "ghcr.io/acme/web" };

    it("uses the connection chosen for the App, else the best match", () => {
        expect(pullConnectionForApp({ ...image, containerRegistryConnectionId: "chosen" }, connections)?.id).toBe(
            "chosen",
        );
        expect(pullConnectionForApp(image, connections)?.id).toBe("ghcr");
    });

    it("uses no connection when the App has credentials of its own, even hidden ones", () => {
        expect(pullConnectionForApp({ ...image, containerRegistryUsername: "" }, connections)).toBeUndefined();
    });

    it("pulls Fastploy's public images without the Organization's connection, unless the App names it", () => {
        const postgres = { containerImageSource: "ghcr.io/fastploy/postgres:18.7@sha256:abc" };
        expect(pullConnectionForApp(postgres, connections)).toBeUndefined();
        expect(pullConnectionForApp({ containerImageSource: "ghcr.io/fastploy/backup-runner:1" }, connections)).toBe(
            undefined,
        );
        expect(pullConnectionForApp({ ...postgres, containerRegistryConnectionId: "chosen" }, connections)?.id).toBe(
            "chosen",
        );
        expect(pullConnectionForApp({ containerImageSource: "ghcr.io/fastploy/private-app" }, connections)?.id).toBe(
            "ghcr",
        );
    });
});

it.each([
    ["10.43.0.17:5000/app-2:build-1", true],
    ["10.43.0.17:5001/app-2@sha256:abc", true],
    ["registry.fastploy.internal/app-2:buildcache", true],
    ["REGISTRY.FASTPLOY.INTERNAL/app-2@sha256:abc", true],
    ["10.43.0.170:5000/app-2", false],
    ["registry-svc/app-2", false],
    ["ghcr.io/acme/web:1", false],
])("knows whether %s names the Compute's own registry", (image, expected) => {
    expect(namesComputeRegistry(image, "10.43.0.17:5000")).toBe(expected);
});

it("refuses the registry's name on a Compute without a registry address yet", () => {
    expect(namesComputeRegistry("registry.fastploy.internal/app", null)).toBe(true);
    expect(namesComputeRegistry("nginx:1", undefined)).toBe(false);
});
