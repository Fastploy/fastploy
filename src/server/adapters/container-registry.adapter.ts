import { createHash } from "node:crypto";
import { type ReadableStream, TransformStream } from "node:stream/web";
import { Agent, fetch, type Response } from "undici";
import type { RegistryProblem } from "@/shared/model/container-registry-connection-edit.model";
import {
    normalizeRegistryHost,
    registryConnectionCovers,
    resolveImageReference,
} from "@/shared/utils/registry-host.utils";
import { bytesWithin } from "../utils/limited-body.utils";
import { assertPublicHostname, publicAddressLookup } from "../utils/outbound-hostname.utils";
import { MANIFEST_ACCEPT } from "./registry-api.adapter";

export class RegistryError extends Error {
    constructor(
        readonly problem: RegistryProblem,
        message: string,
    ) {
        super(message);
        this.name = RegistryError.name;
    }
}

type RegistryCredentials = { username?: string | null; password?: string | null };
export type RegistryAccount = RegistryCredentials & { provider: string; registryHost: string };
export type ResolvedImage = { digest: string; exposedPorts: number[] };
export type ImageReader = {
    manifest(digest: string): Promise<{ bytes: Buffer; contentType: string | null }>;
    blob(digest: string): Promise<ReadableStream<Uint8Array>>;
};

type Manifest = { config?: { digest: string }; manifests?: { digest: string; platform?: Platform }[] };
type Platform = { os?: string; architecture?: string };
type ImageConfig = { config?: { ExposedPorts?: Record<string, unknown> } };
type Headers = Record<string, string>;
/** `layer`: its content may take any time, so only the answer's start is bounded by TIMEOUT_MS. */
type SendInit = { method?: string; headers?: Headers; body?: string; layer?: boolean };

const TIMEOUT_MS = 10_000;
/** How long an answer may bring nothing while it is read; a layer's whole time has no limit. */
const BODY_STALL_MS = 5 * 60_000;
const MAX_REDIRECTS = 5;
/** Registries take manifests of up to 4 MiB; a list of 1,000 names is smaller. */
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const PROBLEMS: Record<number, RegistryProblem> = { 401: "unauthorized", 403: "forbidden", 404: "not_found" };
const GITHUB_HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
// The control plane connects only to addresses `publicAddressLookup` checked, never its own networks.
const dispatcher = new Agent({ connect: { lookup: publicAddressLookup }, bodyTimeout: BODY_STALL_MS });

const problemOf = (status: number) => PROBLEMS[status] ?? "unreachable";
const isRedirect = (status: number) => status >= 300 && status < 400;

async function failure(response: Response, what: string) {
    await response.body?.cancel();
    return new RegistryError(problemOf(response.status), `${what} answered ${response.status}.`);
}

async function request(url: URL, { layer, ...init }: SendInit) {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new Error("it took too long.")), TIMEOUT_MS);
    timer.unref();
    try {
        assertPublicHostname(url.hostname);
        const response = await fetch(url, { ...init, redirect: "manual", dispatcher, signal: late.signal });
        if (layer) clearTimeout(timer);
        return response;
    } catch (error) {
        throw new RegistryError("unreachable", `${url.host} did not answer: ${(error as Error).message}`);
    }
}

/** Follows redirects itself so every hop is checked and credentials never follow a redirect to another host. */
async function send(url: URL, init: SendInit = {}): Promise<Response> {
    let target = url;
    let headers = init.headers ?? {};
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const response = await request(target, { ...init, headers });
        const location = response.headers.get("location");
        if (!isRedirect(response.status) || !location) return response;
        await response.body?.cancel();
        const next = new URL(location, target);
        if (next.origin !== target.origin) {
            const { authorization: _dropped, ...rest } = headers;
            headers = rest;
        }
        target = next;
    }
    throw new RegistryError("unreachable", `${url.host} redirected too often.`);
}

/** A manifest, a config or a list: the registry is whichever one a person named. */
async function documentOf(response: Response, what: string): Promise<Buffer> {
    const body = await bytesWithin(response as unknown as globalThis.Response, MAX_DOCUMENT_BYTES);
    if (!body) throw new RegistryError("unreachable", `${what} sent a larger answer than Fastploy reads.`);
    return body;
}

async function readJson<T>(response: Response, what: string): Promise<T> {
    try {
        return JSON.parse((await documentOf(response, what)).toString("utf8")) as T;
    } catch (error) {
        if (error instanceof RegistryError) throw error;
        throw new RegistryError("unreachable", `${what} did not answer as a container registry.`);
    }
}

function basicAuthorization({ username, password }: RegistryCredentials) {
    if (!username || !password) return undefined;
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function parseChallenge(header: string | null) {
    const scheme = header?.split(" ", 1)[0].toLowerCase();
    const params = Object.fromEntries(
        [...(header ?? "").matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key.toLowerCase(), value]),
    );
    return { scheme, params };
}

/** Docker Hub's registry answers at its own host; every other registry at the host images name. */
function registryUrl(registry: string, path: string) {
    return new URL(path, `https://${registry === "docker.io" ? "registry-1.docker.io" : registry}`);
}

type GetOptions = { accept?: string; method?: string; layer?: boolean };

class RegistrySession {
    private authorization?: string;

    constructor(
        private readonly registry: string,
        private readonly credentials: RegistryCredentials,
        private readonly scope?: string,
    ) {}

    async get(path: string, { accept, method = "GET", layer }: GetOptions = {}): Promise<Response> {
        const url = registryUrl(this.registry, path);
        const headers: Headers = accept ? { accept } : {};
        let response = await send(url, { method, headers: this.authorized(headers), layer });
        if (response.status === 401 && !this.authorization) {
            this.authorization = await this.authorize(response.headers.get("www-authenticate"));
            await response.body?.cancel();
            response = await send(url, { method, headers: this.authorized(headers), layer });
        }
        if (!response.ok) throw await failure(response, this.registry);
        return response;
    }

    async json<T>(path: string, accept?: string): Promise<T> {
        return readJson<T>(await this.get(path, { accept }), this.registry);
    }

    private authorized(headers: Headers) {
        return this.authorization ? { ...headers, authorization: this.authorization } : headers;
    }

    private async authorize(header: string | null) {
        const { scheme, params } = parseChallenge(header);
        if (scheme === "bearer" && params.realm) return `Bearer ${await this.token(params)}`;
        const basic = basicAuthorization(this.credentials);
        if (!basic) throw new RegistryError("unauthorized", `${this.registry} needs credentials.`);
        return basic;
    }

    private async token(params: Record<string, string>) {
        if (!URL.canParse(params.realm)) {
            throw new RegistryError("unreachable", `${this.registry} named an invalid token service.`);
        }
        const url = new URL(params.realm);
        if (params.service) url.searchParams.set("service", params.service);
        const scope = this.scope ?? params.scope;
        if (scope) url.searchParams.set("scope", scope);
        const basic = basicAuthorization(this.credentials);
        const response = await send(url, { headers: basic ? { authorization: basic } : {} });
        if (response.status === 401 || response.status === 403) {
            await response.body?.cancel();
            throw new RegistryError("unauthorized", `${url.host} refused the credentials.`);
        }
        if (!response.ok) throw await failure(response, url.host);
        const body = await readJson<{ token?: string; access_token?: string }>(response, url.host);
        const token = body.token ?? body.access_token;
        if (!token) throw new RegistryError("unreachable", `${url.host} returned no token.`);
        return token;
    }
}

/**
 * An index lists one manifest per platform: linux/amd64, else any Linux one. Only the ports come from it, and
 * images expose the same ports on every platform; the digest stays the index's, which every Server pulls.
 */
async function platformManifest(session: RegistrySession, repository: string, manifest: Manifest) {
    if (!manifest.manifests) return manifest;
    const linux = manifest.manifests.filter(({ platform }) => platform?.os === "linux");
    const entry = linux.find(({ platform }) => platform?.architecture === "amd64") ?? linux[0];
    if (!entry) return {};
    return session.json<Manifest>(`/v2/${repository}/manifests/${entry.digest}`, MANIFEST_ACCEPT);
}

function exposedTcpPorts(config: ImageConfig) {
    return Object.keys(config.config?.ExposedPorts ?? {})
        .flatMap((key) => {
            const [port, protocol = "tcp"] = key.split("/");
            const number = Number(port);
            return protocol === "tcp" && Number.isInteger(number) && number > 0 && number < 65_536 ? [number] : [];
        })
        .sort((a, b) => a - b);
}

const tagOrder = new Intl.Collator("en", { numeric: true });
/** A version tag, such as `1.10`, `v2.0.1` or `1.27-alpine`: its numbers, then what follows them. */
const VERSION_TAG = /^v?(\d+(?:\.\d+)*)([-+].*)?$/;

/** Versions before other tags, the highest first and a bare version before its variants; the rest by name. */
function compareTags(a: string, b: string) {
    const [versionA, versionB] = [VERSION_TAG.exec(a), VERSION_TAG.exec(b)];
    if (!versionA || !versionB) return Number(!!versionB) - Number(!!versionA) || tagOrder.compare(a, b);
    return tagOrder.compare(versionB[1], versionA[1]) || tagOrder.compare(versionA[2] ?? "", versionB[2] ?? "");
}

function sortTags(tags: string[]) {
    return [...tags].sort((a, b) => Number(b === "latest") - Number(a === "latest") || compareTags(a, b));
}

function newestFirst(versions: { at: string | null; tags: string[] }[]) {
    const time = (at: string | null) => Date.parse(at ?? "") || 0;
    return versions.toSorted((a, b) => time(b.at) - time(a.at)).flatMap(({ tags }) => tags);
}

async function githubJson<T>(path: string, token: string): Promise<T> {
    const response = await send(new URL(path, "https://api.github.com"), {
        headers: { ...GITHUB_HEADERS, authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw await failure(response, "GitHub");
    return readJson<T>(response, "GitHub");
}

type GitHubPackage = { name: string; owner: { login: string } };

/**
 * GHCR has no catalog: GitHub's Packages API lists the container packages of the token's user and its visible
 * organizations.
 */
async function githubPackages(token: string) {
    // ponytail: first 100 packages per owner; follow the Link header if accounts outgrow that.
    const list = (owner: string) => `${owner}/packages?package_type=container&per_page=100`;
    const [own, orgs] = await Promise.all([
        githubJson<GitHubPackage[]>(list("/user"), token),
        githubJson<{ login: string }[]>("/user/orgs?per_page=100", token).catch(() => []),
    ]);
    const shared = await Promise.all(
        orgs.map(({ login }) => githubJson<GitHubPackage[]>(list(`/orgs/${login}`), token).catch(() => [])),
    );
    return [own, ...shared].flat().map(({ name, owner }) => `ghcr.io/${owner.login}/${name}`.toLowerCase());
}

type GitHubVersion = { updated_at: string; metadata?: { container?: { tags?: string[] } } };

/** The registry lists tags by name, which leaves commit tags in no order, so GHCR's come from GitHub's Packages API. */
async function githubTags(repository: string, token: string) {
    const [owner, ...path] = repository.split("/");
    const { login } = await githubJson<{ login: string }>("/user", token);
    const account = login.toLowerCase() === owner.toLowerCase() ? "/user" : `/orgs/${owner}`;
    // ponytail: the newest 100 versions; an older tag can still be typed.
    const versions = await githubJson<GitHubVersion[]>(
        `${account}/packages/container/${encodeURIComponent(path.join("/"))}/versions?per_page=100`,
        token,
    );
    return newestFirst(
        versions.map((version) => ({ at: version.updated_at, tags: version.metadata?.container?.tags ?? [] })),
    );
}

async function hubToken({ username, password }: RegistryCredentials) {
    const login = await send(new URL("https://hub.docker.com/v2/auth/token"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identifier: username, secret: password }),
    });
    if (!login.ok) throw await failure(login, "Docker Hub");
    return (await readJson<{ access_token: string }>(login, "Docker Hub")).access_token;
}

async function hubTags(repository: string, credentials: RegistryCredentials) {
    const token = credentials.username && credentials.password ? await hubToken(credentials) : undefined;
    const [namespace, name] = repository.split("/");
    // ponytail: the newest 100 tags; an older one can still be typed.
    const response = await send(
        new URL(
            `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${name}/tags?page_size=100&ordering=last_updated`,
        ),
        { headers: token ? { authorization: `Bearer ${token}` } : {} },
    );
    if (!response.ok) throw await failure(response, "Docker Hub");
    const { results = [] } = await readJson<{ results?: { name: string; last_updated: string | null }[] }>(
        response,
        "Docker Hub",
    );
    return newestFirst(results.map((tag) => ({ at: tag.last_updated, tags: [tag.name] })));
}

/**
 * Empty when the API refuses, such as a token without access to GitHub's API: the registry's own list still works then.
 */
async function datedTags(registry: string, repository: string, credentials: RegistryCredentials) {
    try {
        if (registry === "ghcr.io" && credentials.password) return await githubTags(repository, credentials.password);
        if (registry === "docker.io") return await hubTags(repository, credentials);
    } catch (error) {
        if (!(error instanceof RegistryError)) throw error;
    }
    return [];
}

/** Docker Hub has no catalog either; its Hub API lists a namespace's repositories after a login. */
async function hubRepositories(account: RegistryAccount, namespace: string) {
    const token = await hubToken(account);
    const response = await send(
        new URL(`https://hub.docker.com/v2/namespaces/${namespace}/repositories?page_size=100`),
        {
            headers: { authorization: `Bearer ${token}` },
        },
    );
    if (!response.ok) throw await failure(response, "Docker Hub");
    const { results = [] } = await readJson<{ results?: { namespace: string; name: string }[] }>(
        response,
        "Docker Hub",
    );
    return results.map((repository) => `${repository.namespace}/${repository.name}`);
}

async function catalog(account: RegistryAccount, registry: string) {
    const session = new RegistrySession(registry, account, "registry:catalog:*");
    const { repositories = [] } = await session.json<{ repositories?: string[] }>("/v2/_catalog?n=1000");
    return repositories.map((name) => `${registry}/${name}`);
}

/** GHCR takes classic tokens with a packages scope; GitHub names a classic token's scopes on every answer. */
async function checkGitHubToken(token: string) {
    const response = await send(new URL("https://api.github.com/user"), {
        headers: { ...GITHUB_HEADERS, authorization: `Bearer ${token}` },
    });
    await response.body?.cancel();
    if (!response.ok) throw new RegistryError(problemOf(response.status), `GitHub answered ${response.status}.`);
    const scopes = (response.headers.get("x-oauth-scopes") ?? "").split(",").map((scope) => scope.trim());
    if (!scopes.some((scope) => scope.endsWith(":packages")))
        throw new RegistryError("forbidden", "The token has no packages scope.");
}

const sha256 = (body: Buffer) => `sha256:${createHash("sha256").update(body).digest("hex")}`;

class ContainerRegistryAdapter {
    /**
     * HEAD requests do not count against Docker Hub's pull limits, which every Organization shares through the control
     * plane. A registry that names no digest there gets a GET, whose manifest is hashed.
     */
    async digest(reference: string, credentials: RegistryCredentials = {}) {
        const { registry, repository, tag, digest: pinned } = resolveImageReference(reference);
        const session = new RegistrySession(registry, credentials, `repository:${repository}:pull`);
        const path = `/v2/${repository}/manifests/${pinned ?? tag}`;
        const head = await session.get(path, { accept: MANIFEST_ACCEPT, method: "HEAD" });
        await head.body?.cancel();
        const named = pinned ?? head.headers.get("docker-content-digest");
        if (named) return named;
        return sha256(await documentOf(await session.get(path, { accept: MANIFEST_ACCEPT }), registry));
    }

    async resolve(reference: string, credentials: RegistryCredentials = {}): Promise<ResolvedImage> {
        const { registry, repository, tag, digest: pinned } = resolveImageReference(reference);
        const session = new RegistrySession(registry, credentials, `repository:${repository}:pull`);
        const response = await session.get(`/v2/${repository}/manifests/${pinned ?? tag}`, {
            accept: MANIFEST_ACCEPT,
        });
        const body = await documentOf(response, registry);
        const digest = pinned ?? response.headers.get("docker-content-digest") ?? sha256(body);
        const manifest = await platformManifest(session, repository, JSON.parse(body.toString("utf8")) as Manifest);
        const config = manifest.config
            ? await session.json<ImageConfig>(`/v2/${repository}/blobs/${manifest.config.digest}`)
            : {};
        return { digest, exposedPorts: exposedTcpPorts(config) };
    }

    async listTags(image: string, credentials: RegistryCredentials = {}) {
        const { registry, repository } = resolveImageReference(image);
        const dated = await datedTags(registry, repository, credentials);
        if (dated.length) return dated;
        const session = new RegistrySession(registry, credentials, `repository:${repository}:pull`);
        // ponytail: one page of 1,000 tags; follow the Link header if a repository outgrows that.
        const { tags } = await session.json<{ tags?: string[] | null }>(`/v2/${repository}/tags/list?n=1000`);
        return sortTags(tags ?? []);
    }

    async listRepositories(account: RegistryAccount) {
        const [registry, namespace] = normalizeRegistryHost(account.registryHost).split("/");
        const names =
            account.provider === "GHCR"
                ? await githubPackages(account.password ?? "")
                : account.provider === "DOCKER_HUB"
                  ? await hubRepositories(account, namespace ?? account.username ?? "")
                  : await catalog(account, registry);
        return names.filter((name) => registryConnectionCovers(account.registryHost, name)).sort();
    }

    /** A manifest comes as its exact bytes, whose digest is checked; a blob as a stream. */
    reader(image: string, credentials: RegistryCredentials = {}): ImageReader {
        const { registry, repository } = resolveImageReference(image);
        const session = new RegistrySession(registry, credentials, `repository:${repository}:pull`);
        return {
            async manifest(digest) {
                const response = await session.get(`/v2/${repository}/manifests/${digest}`, {
                    accept: MANIFEST_ACCEPT,
                });
                const bytes = await documentOf(response, registry);
                if (sha256(bytes) !== digest)
                    throw new RegistryError("unreachable", `${registry} sent another image than ${digest}.`);
                return { bytes, contentType: response.headers.get("content-type") };
            },
            async blob(digest) {
                const response = await session.get(`/v2/${repository}/blobs/${digest}`, { layer: true });
                if (!response.body)
                    throw new RegistryError("unreachable", `${registry} sent no content for ${digest}.`);
                // Piped at once, so the body is locked: fetch cancels the unread body of a Response that is garbage
                // collected, which this one is once dropped here, while the copy still opens its upload session.
                return response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>());
            },
        };
    }

    /** GHCR's token is checked for its packages scope instead of signing in. */
    async checkCredentials(account: RegistryAccount) {
        if (account.provider === "GHCR") return checkGitHubToken(account.password ?? "");
        const [registry] = normalizeRegistryHost(account.registryHost).split("/");
        await (await new RegistrySession(registry, account).get("/v2/")).body?.cancel();
    }
}

const containerRegistryAdapter = new ContainerRegistryAdapter();
export default containerRegistryAdapter;
