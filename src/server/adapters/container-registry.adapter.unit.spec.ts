import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { fakeAbortTimeouts } from "@/__tests__/abort-timeout.utils";
import {
    type FakeRegistryState,
    fakeImageDigest,
    fakeRegistryRequests,
    setFakeRegistry,
    startFakeRegistry,
} from "@/__tests__/fake-registry.utils";
import containerRegistryAdapter, { RegistryError } from "./container-registry.adapter";

vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);

const github = {
    token: "ghp_good",
    scopes: "repo, read:packages",
    packages: { octo: ["tool"], acme: ["web", "public"], secretorg: ["x"] },
    hiddenOrgs: ["secretorg"],
};
const web = { ports: ["3000/tcp", "9090/udp"], architectures: ["amd64", "arm64"] };
const registries = (): FakeRegistryState => ({
    hosts: {
        "ghcr.io": {
            username: "octo",
            password: "ghp_good",
            repositories: {
                "acme/web": { private: true, tags: { "1.9": web, "1.10": web, latest: web, beta: web } },
                "acme/secret": { denied: true, tags: { latest: {} } },
                "acme/public": { tags: { latest: { ports: ["80/tcp", "443/tcp"] } } },
                "fastploy/postgres": { tags: { "18": { layers: ["base layer"], architectures: ["amd64"] } } },
            },
        },
        "registry-1.docker.io": { repositories: { "library/nginx": { tags: { alpine: { ports: ["80/tcp"] } } } } },
        "registry.example.com": {
            auth: "basic",
            username: "deploy",
            password: "pw",
            noDigestHeader: true,
            repositories: { "team/api": { private: true, tags: { v1: { ports: ["8080/tcp"] } } } },
        },
        "down.example.com": { down: true },
    },
    github,
    hub: { username: "acme", password: "dckr_pat", repositories: { acme: ["web", "worker"] } },
});

let server: Server;
beforeAll(async () => {
    server = await startFakeRegistry(registries());
});
beforeEach(() => {
    setFakeRegistry(registries());
    fakeRegistryRequests.length = 0;
});
afterAll(() => server.close());

const problem = (promise: Promise<unknown>) =>
    promise.then(
        () => "resolved",
        (error: unknown) => (error instanceof RegistryError ? error.problem : String(error)),
    );

describe("resolve", () => {
    it("pins a private multi-arch tag to its index digest, with the ports of its Linux image", async () => {
        const resolved = await containerRegistryAdapter.resolve("ghcr.io/acme/web:1.10", {
            username: "octo",
            password: "ghp_good",
        });

        expect(resolved).toEqual({ digest: fakeImageDigest(web), exposedPorts: [3000] });
        const blobRequests = fakeRegistryRequests.filter(({ host }) => host === "blobs.ghcr.io");
        expect(blobRequests).toHaveLength(1);
        expect(blobRequests[0].authorization).toBeUndefined();
        expect(fakeRegistryRequests.find(({ path }) => path === "/token")?.authorization).toMatch(/^Basic /);
    });

    it("reads Docker Hub's official images from library/ anonymously", async () => {
        const resolved = await containerRegistryAdapter.resolve("nginx:alpine");

        expect(resolved.exposedPorts).toEqual([80]);
        expect(fakeRegistryRequests.map(({ host, path }) => `${host}${path}`)).toContain(
            "registry-1.docker.io/v2/library/nginx/manifests/alpine",
        );
    });

    it("signs in with basic auth and hashes the manifest when the registry sends no digest", async () => {
        const resolved = await containerRegistryAdapter.resolve("registry.example.com/team/api:v1", {
            username: "deploy",
            password: "pw",
        });

        expect(resolved).toEqual({ digest: fakeImageDigest({ ports: ["8080/tcp"] }), exposedPorts: [8080] });
    });

    it("keeps a digest the reference already names", async () => {
        const digest = fakeImageDigest({ ports: ["80/tcp", "443/tcp"] });
        const resolved = await containerRegistryAdapter.resolve(`ghcr.io/acme/public@${digest}`);

        expect(resolved).toEqual({ digest, exposedPorts: [80, 443] });
    });

    it.each([
        ["a private image without credentials", "ghcr.io/acme/web:1.10", {}, "unauthorized"],
        ["a rejected token", "ghcr.io/acme/web:1.10", { username: "octo", password: "wrong" }, "unauthorized"],
        ["a basic registry without credentials", "registry.example.com/team/api:v1", {}, "unauthorized"],
        [
            "a repository the token may not pull",
            "ghcr.io/acme/secret:latest",
            { username: "octo", password: "ghp_good" },
            "forbidden",
        ],
        ["a tag that does not exist", "ghcr.io/acme/public:nope", {}, "not_found"],
        ["a registry that does not answer", "down.example.com/app:1", {}, "unreachable"],
        ["a registry on a private network", "10.0.0.5:5000/app:1", {}, "unreachable"],
    ])("says why it cannot resolve %s", async (_case, reference, credentials, expected) => {
        expect(await problem(containerRegistryAdapter.resolve(reference, credentials))).toBe(expected);
    });

    it("never contacts a private address", async () => {
        await problem(containerRegistryAdapter.resolve("10.0.0.5:5000/app:1"));

        expect(fakeRegistryRequests).toEqual([]);
    });
});

describe("reader", () => {
    const image = { layers: ["base layer"], architectures: ["amd64"] };

    it("reads a public image's manifests by digest and streams its blobs from the storage host, without credentials", async () => {
        const reader = containerRegistryAdapter.reader(`ghcr.io/fastploy/postgres:18@${fakeImageDigest(image)}`);
        const index = await reader.manifest(fakeImageDigest(image));
        const [platform] = (JSON.parse(index.bytes.toString()) as { manifests: { digest: string }[] }).manifests;
        const manifest = JSON.parse((await reader.manifest(platform?.digest ?? "")).bytes.toString()) as {
            layers: { digest: string }[];
        };
        fakeRegistryRequests.length = 0;
        const chunks: Uint8Array[] = [];
        for await (const chunk of await reader.blob(manifest.layers[0]?.digest ?? "")) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString()).toBe("base layer");
        expect(fakeRegistryRequests.find(({ host }) => host === "blobs.ghcr.io")?.authorization).toBeUndefined();
    });

    it("keeps a blob's stream readable when its response is garbage collected before the upload reads it", async () => {
        setFlagsFromString("--expose-gc");
        const gc = runInNewContext("gc") as () => void;
        const reader = containerRegistryAdapter.reader(`ghcr.io/fastploy/postgres:18@${fakeImageDigest(image)}`);
        const index = await reader.manifest(fakeImageDigest(image));
        const [platform] = (JSON.parse(index.bytes.toString()) as { manifests: { digest: string }[] }).manifests;
        const manifest = JSON.parse((await reader.manifest(platform?.digest ?? "")).bytes.toString()) as {
            layers: { digest: string }[];
        };
        const blob = await reader.blob(manifest.layers[0]?.digest ?? "");
        // Each turn of the event loop lets the finalizers of what gc() collected run.
        for (let pass = 0; pass < 5; pass++) {
            gc();
            await new Promise(setImmediate);
        }

        const chunks: Uint8Array[] = [];
        for await (const chunk of blob) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString()).toBe("base layer");
    });

    it("goes on with a layer that takes hours to read", async () => {
        const layer = "layer ".repeat(1_000_000);
        const state = registries();
        state.hosts["ghcr.io"] = { repositories: { "fastploy/large": { tags: { "1": { layers: [layer] } } } } };
        setFakeRegistry(state);
        const reader = containerRegistryAdapter.reader("ghcr.io/fastploy/large:1");
        fakeAbortTimeouts();
        try {
            const blob = await reader.blob(`sha256:${createHash("sha256").update(layer).digest("hex")}`);
            // Nothing reads it meanwhile, so most of it still waits in the registry.
            await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
            const chunks: Uint8Array[] = [];
            for await (const chunk of blob) chunks.push(chunk);
            expect(Buffer.concat(chunks).byteLength).toBe(layer.length);
        } finally {
            vi.useRealTimers();
        }
    });

    it("says when the registry holds no manifest of the digest", async () => {
        const reader = containerRegistryAdapter.reader("ghcr.io/fastploy/postgres:18");
        await expect(reader.manifest(`sha256:${"0".repeat(64)}`)).rejects.toThrow(RegistryError);
    });
});

describe("digest", () => {
    it("reads the digest a tag names from one HEAD, and hashes the manifest where the registry names none", async () => {
        const credentials = { username: "octo", password: "ghp_good" };

        expect(await containerRegistryAdapter.digest("ghcr.io/acme/web:latest", credentials)).toBe(
            fakeImageDigest(web),
        );
        const manifestRequests = fakeRegistryRequests.filter(({ path }) => path === "/v2/acme/web/manifests/latest");
        expect(manifestRequests.at(-1)).toMatchObject({ method: "HEAD" });
        expect(manifestRequests.map(({ method }) => method)).toEqual(["HEAD", "HEAD"]);

        const hashed = await containerRegistryAdapter.digest("registry.example.com/team/api:v1", {
            username: "deploy",
            password: "pw",
        });
        expect(hashed).toBe(fakeImageDigest({ ports: ["8080/tcp"] }));
        const pinned = fakeImageDigest({ ports: ["80/tcp", "443/tcp"] });
        expect(await containerRegistryAdapter.digest(`ghcr.io/acme/public@${pinned}`)).toBe(pinned);
    });

    it("says why a tag has no digest", async () => {
        expect(await problem(containerRegistryAdapter.digest("ghcr.io/acme/web:1.10"))).toBe("unauthorized");
        expect(await problem(containerRegistryAdapter.digest("ghcr.io/acme/public:nope"))).toBe("not_found");
    });
});

describe("listTags", () => {
    const token = { username: "octo", password: "ghp_good" };
    const commits = [
        { tags: ["a1b2c3d"], updated: "2026-09-20T10:00:00Z" },
        { tags: [], updated: "2026-09-29T10:00:00Z" },
        { tags: ["latest", "f00ba47"], updated: "2026-09-28T10:00:00Z" },
        { tags: ["0c0ffee"], updated: "2026-09-24T10:00:00Z" },
    ];

    it("lists a GHCR organization's tags newest first, from GitHub's Packages API", async () => {
        setFakeRegistry({ ...registries(), github: { ...github, versions: { "acme/web": commits } } });

        expect(await containerRegistryAdapter.listTags("ghcr.io/acme/web", token)).toEqual([
            "latest",
            "f00ba47",
            "0c0ffee",
            "a1b2c3d",
        ]);
        expect(fakeRegistryRequests.map(({ host, path }) => `${host}${path}`)).toContain(
            "api.github.com/orgs/acme/packages/container/web/versions",
        );
    });

    it("reads the token's own packages under /user, a nested name included", async () => {
        setFakeRegistry({ ...registries(), github: { ...github, versions: { "octo/tools/cli": commits } } });

        expect(await containerRegistryAdapter.listTags("ghcr.io/octo/tools/cli", token)).toEqual([
            "latest",
            "f00ba47",
            "0c0ffee",
            "a1b2c3d",
        ]);
        expect(fakeRegistryRequests.map(({ path }) => path)).toContain("/user/packages/container/tools%2Fcli/versions");
    });

    it("falls back to the registry's list, latest and then versions highest first, when the APIs have none", async () => {
        const tags = await containerRegistryAdapter.listTags("ghcr.io/acme/web", token);

        expect(tags).toEqual(["latest", "1.10", "1.9", "beta"]);
        expect(await containerRegistryAdapter.listTags("nginx")).toEqual(["alpine"]);
    });

    it("lists Docker Hub tags newest first, anonymously for official images and signed in for the account's own", async () => {
        setFakeRegistry({
            ...registries(),
            hub: {
                username: "acme",
                password: "dckr_pat",
                repositories: { acme: ["web"] },
                tags: {
                    "library/nginx": [
                        { tags: ["1.27"], updated: "2026-08-01T00:00:00Z" },
                        { tags: ["alpine"], updated: "2026-09-01T00:00:00Z" },
                    ],
                    "acme/web": commits,
                },
            },
        });

        expect(await containerRegistryAdapter.listTags("nginx")).toEqual(["alpine", "1.27"]);
        expect(await containerRegistryAdapter.listTags("acme/web", { username: "acme", password: "dckr_pat" })).toEqual(
            ["latest", "f00ba47", "0c0ffee", "a1b2c3d"],
        );
        expect(fakeRegistryRequests.filter(({ path }) => path === "/v2/auth/token")).toHaveLength(1);
    });

    it("sorts other registries' tags: latest, then versions highest first, bare before variants, then the rest", async () => {
        const tags = ["e4bb774", "1.9", "beta", "v2.0.0", "1.10-alpine", "latest", "1.10", "1.10.1-rc.1", "main"];
        setFakeRegistry({
            ...registries(),
            hosts: {
                "registry.example.com": {
                    repositories: { "team/api": { tags: Object.fromEntries(tags.map((tag) => [tag, {}])) } },
                },
            },
        });

        expect(await containerRegistryAdapter.listTags("registry.example.com/team/api")).toEqual([
            "latest",
            "v2.0.0",
            "1.10.1-rc.1",
            "1.10",
            "1.10-alpine",
            "1.9",
            "beta",
            "e4bb774",
            "main",
        ]);
    });
});

describe("listRepositories", () => {
    it("lists GHCR packages of the token's user and its organizations, inside the namespace", async () => {
        const all = await containerRegistryAdapter.listRepositories({
            provider: "GHCR",
            registryHost: "ghcr.io",
            password: "ghp_good",
        });
        const acme = await containerRegistryAdapter.listRepositories({
            provider: "GHCR",
            registryHost: "ghcr.io/acme",
            password: "ghp_good",
        });

        expect(all).toEqual(["ghcr.io/acme/public", "ghcr.io/acme/web", "ghcr.io/octo/tool"]);
        expect(acme).toEqual(["ghcr.io/acme/public", "ghcr.io/acme/web"]);
    });

    it("lists a Docker Hub namespace through the Hub API", async () => {
        const repositories = await containerRegistryAdapter.listRepositories({
            provider: "DOCKER_HUB",
            registryHost: "docker.io",
            username: "acme",
            password: "dckr_pat",
        });

        expect(repositories).toEqual(["acme/web", "acme/worker"]);
    });

    it("reads other registries' catalog", async () => {
        const repositories = await containerRegistryAdapter.listRepositories({
            provider: "GENERIC",
            registryHost: "https://registry.example.com/",
            username: "deploy",
            password: "pw",
        });

        expect(repositories).toEqual(["registry.example.com/team/api"]);
    });

    it("says when GitHub or Docker Hub refuse the credentials", async () => {
        const github = containerRegistryAdapter.listRepositories({
            provider: "GHCR",
            registryHost: "ghcr.io",
            password: "bad",
        });
        const hub = containerRegistryAdapter.listRepositories({
            provider: "DOCKER_HUB",
            registryHost: "docker.io",
            username: "acme",
            password: "bad",
        });

        expect(await problem(github)).toBe("unauthorized");
        expect(await problem(hub)).toBe("unauthorized");
    });
});

describe("checkCredentials", () => {
    it("accepts a classic GitHub token with a packages scope", async () => {
        await expect(
            containerRegistryAdapter.checkCredentials({
                provider: "GHCR",
                registryHost: "ghcr.io",
                password: "ghp_good",
            }),
        ).resolves.toBeUndefined();
    });

    it("refuses a GitHub token without read:packages, and one GitHub rejects", async () => {
        setFakeRegistry({ ...registries(), github: { ...github, scopes: "repo" } });
        const withoutScope = containerRegistryAdapter.checkCredentials({
            provider: "GHCR",
            registryHost: "ghcr.io",
            password: "ghp_good",
        });
        const rejected = containerRegistryAdapter.checkCredentials({
            provider: "GHCR",
            registryHost: "ghcr.io",
            password: "nope",
        });

        expect(await problem(withoutScope)).toBe("forbidden");
        expect(await problem(rejected)).toBe("unauthorized");
    });

    it("signs in to other registries the way a pull does", async () => {
        const account = { provider: "GENERIC", registryHost: "registry.example.com", username: "deploy" };

        await expect(
            containerRegistryAdapter.checkCredentials({ ...account, password: "pw" }),
        ).resolves.toBeUndefined();
        expect(await problem(containerRegistryAdapter.checkCredentials({ ...account, password: "bad" }))).toBe(
            "unauthorized",
        );
    });
});
