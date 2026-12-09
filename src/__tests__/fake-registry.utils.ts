import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type * as Undici from "undici";

/**
 * A fake of the registries the control plane talks to, served by one local HTTP server: Docker Registry v2
 * with a bearer-token realm (or basic auth), manifests, indexes, config blobs, tags and the catalog, plus the
 * GitHub Packages and Docker Hub APIs. Specs route undici's `fetch` here with `withFakeRegistry`, so the
 * client's real requests, auth handshakes and redirects run; only the address changes.
 *
 * ```ts
 * vi.mock("undici", async (original) =>
 *     (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
 * );
 * ```
 */
export type FakeImage = {
    ports?: string[];
    architectures?: string[];
    revision?: number;
    /** Its layers' contents: the image is then a complete OCI image, which a registry takes as it is copied. */
    layers?: string[];
};
type FakeRegistryHost = {
    auth?: "bearer" | "basic";
    username?: string;
    password?: string;
    /** Repositories by path, such as `acme/web`, with their tags. */
    repositories?: Record<string, { tags: Record<string, FakeImage>; private?: boolean; denied?: boolean }>;
    /** Omit `Docker-Content-Digest`, as some registries do. */
    noDigestHeader?: boolean;
    /** Close every connection, like a registry on a network the control plane cannot reach. */
    down?: boolean;
};
/** A tag or package version as an API dates it: when it was last pushed. */
type FakeDatedTags = { tags: string[]; updated: string };
export type FakeRegistryState = {
    hosts: Record<string, FakeRegistryHost>;
    github?: {
        token: string;
        scopes?: string;
        packages: Record<string, string[]>;
        hiddenOrgs?: string[];
        /** Package versions by `owner/package`, as the Packages API lists them. */
        versions?: Record<string, FakeDatedTags[]>;
    };
    hub?: {
        username: string;
        password: string;
        /** The account's own repositories by namespace; their tags need the sign-in. */
        repositories: Record<string, string[]>;
        /** Tags by `namespace/repository`, as the Hub API lists them. */
        tags?: Record<string, FakeDatedTags[]>;
    };
};

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Request = { host: string; path: string; query: URLSearchParams; authorization?: string; body: string };

let port = 0;
let state: FakeRegistryState = { hosts: {} };
/** Every request the fake received: host, path and the Authorization header it came with. */
export const fakeRegistryRequests: { method: string; host: string; path: string; authorization?: string }[] = [];

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => ({
    status,
    body,
    headers,
});
const digestOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const basic = (username?: string, password?: string) =>
    `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

const OCI = {
    manifest: "application/vnd.oci.image.manifest.v1+json",
    index: "application/vnd.oci.image.index.v1+json",
    config: "application/vnd.oci.image.config.v1+json",
    layer: "application/vnd.oci.image.layer.v1.tar+gzip",
};
const descriptor = (mediaType: string, content: string) => ({
    mediaType,
    digest: digestOf(content),
    size: Buffer.byteLength(content),
});

/** A complete OCI image: its manifest, or an index of one per architecture, and every blob behind it. */
function ociDocuments(image: FakeImage, layers: string[]) {
    const config = JSON.stringify({ architecture: "amd64", os: "linux", revision: image.revision ?? 0 });
    const manifest = JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI.manifest,
        config: descriptor(OCI.config, config),
        layers: layers.map((layer) => descriptor(OCI.layer, layer)),
    });
    const blobs = new Map([config, manifest, ...layers].map((content) => [digestOf(content), content]));
    if (!image.architectures) return { top: manifest, blobs };
    const index = JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI.index,
        manifests: image.architectures.map((architecture) => ({
            ...descriptor(OCI.manifest, manifest),
            platform: { os: "linux", architecture },
        })),
    });
    blobs.set(digestOf(index), index);
    return { top: index, blobs };
}

/** The documents a tag resolves to: its manifest or index, and every manifest and config blob behind it. */
function documents(image: FakeImage) {
    if (image.layers) return ociDocuments(image, image.layers);
    const config = JSON.stringify({
        config: { ExposedPorts: Object.fromEntries((image.ports ?? []).map((port) => [port, {}])) },
        revision: image.revision ?? 0,
    });
    const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: digestOf(config) }, layers: [] });
    const blobs = new Map([
        [digestOf(config), config],
        [digestOf(manifest), manifest],
    ]);
    if (!image.architectures) return { top: manifest, blobs };
    const index = JSON.stringify({
        schemaVersion: 2,
        manifests: [
            { digest: digestOf("attestation"), platform: { os: "unknown", architecture: "unknown" } },
            ...image.architectures.map((architecture) => ({
                digest: digestOf(manifest),
                platform: { os: "linux", architecture },
            })),
        ],
    });
    blobs.set(digestOf(index), index);
    return { top: index, blobs };
}

/** The digest a tag names now, as a pull would resolve it. */
export function fakeImageDigest(image: FakeImage) {
    return digestOf(documents(image).top);
}

function tokenReply(host: FakeRegistryHost, request: Request): Reply {
    if (!request.authorization) return json(200, { token: "anonymous" });
    if (request.authorization !== basic(host.username, host.password)) return json(401, { errors: [] });
    return json(200, { access_token: `user:${host.username}` });
}

function signedIn(host: FakeRegistryHost, authorization?: string) {
    if (host.auth === "basic") return authorization === basic(host.username, host.password);
    return authorization === `Bearer user:${host.username}`;
}

function challenge(name: string, host: FakeRegistryHost, request: Request): Reply {
    const header =
        host.auth === "basic"
            ? 'Basic realm="registry"'
            : `Bearer realm="https://${name}/token",service="${name}",scope="${request.query.get("scope") ?? ""}"`;
    return json(401, { errors: [{ code: "UNAUTHORIZED" }] }, { "www-authenticate": header });
}

function registryReply(name: string, host: FakeRegistryHost, request: Request): Reply {
    if (request.path === "/token") return tokenReply(host, request);
    if (!request.authorization) return challenge(name, host, request);
    const user = signedIn(host, request.authorization);
    if (request.authorization !== "Bearer anonymous" && !user) return json(401, { errors: [] });
    if (request.path === "/v2/") return json(200, {});
    if (request.path === "/v2/_catalog") return json(200, { repositories: Object.keys(host.repositories ?? {}) });
    const [, repository, kind, reference] = /^\/v2\/(.+)\/(manifests|blobs|tags)\/(.+)$/.exec(request.path) ?? [];
    const found = host.repositories?.[repository ?? ""];
    if (!found || (found.private && !user)) return json(401, { errors: [{ code: "UNAUTHORIZED" }] });
    if (found.denied) return json(403, { errors: [{ code: "DENIED" }] });
    if (kind === "tags") return json(200, { name: repository, tags: Object.keys(found.tags) });
    return contentReply(name, host, found.tags, kind, reference);
}

function contentReply(
    name: string,
    host: FakeRegistryHost,
    tags: Record<string, FakeImage>,
    kind: string,
    reference: string,
): Reply {
    const tagged = tags[reference];
    if (kind === "manifests" && tagged) {
        const { top } = documents(tagged);
        return {
            status: 200,
            body: top,
            headers: host.noDigestHeader ? {} : { "docker-content-digest": digestOf(top) },
        };
    }
    const blob = Object.values(tags)
        .map((image) => documents(image).blobs.get(reference))
        .find(Boolean);
    if (!blob) return json(404, { errors: [{ code: "MANIFEST_UNKNOWN" }] });
    // Registries send config blobs from a storage host, which must not receive the registry's credentials.
    if (kind === "blobs" && !name.startsWith("blobs."))
        return { status: 307, headers: { location: `https://blobs.${name}/v2/x/blobs/${reference}` } };
    return { status: 200, body: blob };
}

/** A package's versions, under `/user` for the token's own login (octo) or `/orgs/<org>`. */
function githubVersionsReply(github: NonNullable<FakeRegistryState["github"]>, path: string): Reply {
    const [, org, name = ""] = /^\/(?:user|orgs\/([^/]+))\/packages\/container\/([^/]+)\/versions$/.exec(path) ?? [];
    const owner = org ?? "octo";
    if (github.hiddenOrgs?.includes(owner)) return json(403, { message: "Forbidden" });
    const versions = github.versions?.[`${owner}/${decodeURIComponent(name)}`];
    if (!versions) return json(404, { message: "Package not found." });
    return json(
        200,
        versions.map(({ tags, updated }, index) => ({
            id: index,
            name: digestOf(`${owner}/${name}/${index}`),
            updated_at: updated,
            metadata: { package_type: "container", container: { tags } },
        })),
    );
}

function githubReply(request: Request): Reply {
    const github = state.github;
    if (!github || request.authorization !== `Bearer ${github.token}`) return json(401, { message: "Bad credentials" });
    if (request.path === "/user") return json(200, { login: "octo" }, { "x-oauth-scopes": github.scopes ?? "" });
    if (request.path.endsWith("/versions")) return githubVersionsReply(github, request.path);
    if (request.path === "/user/orgs")
        return json(
            200,
            Object.keys(github.packages)
                .filter((owner) => owner !== "octo")
                .map((login) => ({ login })),
        );
    const owner = request.path === "/user/packages" ? "octo" : /^\/orgs\/([^/]+)\/packages$/.exec(request.path)?.[1];
    if (!owner || github.hiddenOrgs?.includes(owner)) return json(403, { message: "Forbidden" });
    return json(
        200,
        (github.packages[owner] ?? []).map((name) => ({ name, owner: { login: owner } })),
    );
}

/** A repository's tags: public ones for anyone, the account's own only after its sign-in. */
function hubTagsReply(request: Request, namespace: string, name: string): Reply {
    const signedIn = request.authorization === "Bearer hub-token";
    if (request.authorization && !signedIn) return json(401, {});
    const own = state.hub?.repositories[namespace]?.includes(name);
    const tags = state.hub?.tags?.[`${namespace}/${name}`];
    if (!tags || (own && !signedIn)) return json(404, { message: "object not found" });
    return json(200, {
        results: tags.flatMap(({ tags, updated }) => tags.map((tag) => ({ name: tag, last_updated: updated }))),
    });
}

function hubReply(request: Request): Reply {
    const hub = state.hub;
    if (request.path === "/v2/auth/token") {
        const { identifier, secret } = JSON.parse(request.body || "{}") as { identifier?: string; secret?: string };
        return hub && identifier === hub.username && secret === hub.password
            ? json(200, { access_token: "hub-token" })
            : json(401, { detail: "Incorrect authentication credentials" });
    }
    const [, tagsOf, repository] = /^\/v2\/namespaces\/([^/]+)\/repositories\/([^/]+)\/tags$/.exec(request.path) ?? [];
    if (tagsOf && repository) return hubTagsReply(request, tagsOf, repository);
    const namespace = /^\/v2\/namespaces\/([^/]+)\/repositories$/.exec(request.path)?.[1] ?? "";
    if (request.authorization !== "Bearer hub-token") return json(401, {});
    return json(200, { results: (hub?.repositories[namespace] ?? []).map((name) => ({ namespace, name })) });
}

function reply(request: Request): Reply | undefined {
    if (request.host === "api.github.com") return githubReply(request);
    if (request.host === "hub.docker.com") return hubReply(request);
    const name = request.host.replace(/^blobs\./, "");
    const host = state.hosts[name];
    if (!host || host.down) return undefined;
    if (request.host.startsWith("blobs."))
        return contentReply(request.host, host, allImages(host), "blobs", request.path.split("/").pop() ?? "");
    return registryReply(name, host, request);
}

/** Every image of the host, keyed so that images of several repositories never share a key. */
function allImages(host: FakeRegistryHost): Record<string, FakeImage> {
    const images = Object.values(host.repositories ?? {}).flatMap(({ tags }) => Object.values(tags));
    return Object.fromEntries(images.map((image, index) => [`image-${index}`, image]));
}

async function handle(incoming: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const url = new URL(incoming.url ?? "/", "http://fake");
    const request: Request = {
        host: String(incoming.headers["x-fake-host"]),
        path: url.pathname,
        query: url.searchParams,
        authorization: incoming.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
    };
    fakeRegistryRequests.push({
        method: incoming.method ?? "GET",
        host: request.host,
        path: request.path,
        authorization: request.authorization,
    });
    const answer = reply(request);
    if (!answer) {
        incoming.socket.destroy();
        return;
    }
    const body =
        answer.body === undefined ? "" : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers }).end(body);
}

/** Starts the fake with these registries and APIs; `setFakeRegistry` changes them while it runs. */
export async function startFakeRegistry(initial: FakeRegistryState): Promise<Server> {
    state = initial;
    fakeRegistryRequests.length = 0;
    const server = createServer((incoming, response) => void handle(incoming, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    return server;
}

export function setFakeRegistry(next: FakeRegistryState) {
    state = next;
}

/** undici with `fetch` sending every request to the fake, naming the host it was meant for. */
export function withFakeRegistry(actual: typeof Undici): typeof Undici {
    const fetch = ((input: URL | string, init: Undici.RequestInit = {}) => {
        const target = new URL(String(input));
        const headers = { ...(init.headers as Record<string, string>), "x-fake-host": target.host };
        const local = new URL(`${target.pathname}${target.search}`, `http://127.0.0.1:${port}`);
        return actual.fetch(local, { ...init, headers, dispatcher: undefined });
    }) as typeof actual.fetch;
    return { ...actual, fetch };
}
