/** Registry hosts written differently but meaning Docker Hub. */
const DOCKER_HUB_ALIASES = ["docker.io", "index.docker.io", "registry-1.docker.io"];

/**
 * A Registry connection's scope as it compares: a host written with or without a scheme or trailing slash,
 * optionally followed by a namespace such as `ghcr.io/acme`.
 */
export function normalizeRegistryHost(host: string | null | undefined) {
    // Every scheme and empty or blank path part goes, so normalizing a result again changes nothing.
    const [first = "", ...path] = (host ?? "")
        .trim()
        .toLowerCase()
        .replace(/^(?:https?:\/\/)+/, "")
        .split("/")
        .map((part) => part.trim())
        .filter(Boolean);
    return [DOCKER_HUB_ALIASES.includes(first) ? "docker.io" : first, ...path].join("/");
}

/** An image reference in parts. Docker Hub's official images live in `library/`. */
type ImageReference = { registry: string; repository: string; tag: string; digest?: string };

/**
 * A reference with Docker's defaults filled in: Docker Hub, `library/` and `latest`. It does not validate;
 * `parseImageReference` in `image-reference.utils.ts` refuses what Docker would.
 */
export function resolveImageReference(reference: string): ImageReference {
    const [name = "", digest] = reference.trim().split("@");
    const slash = name.lastIndexOf("/");
    const colon = name.lastIndexOf(":");
    const tagged = colon > slash;
    const path = tagged ? name.slice(0, colon) : name;
    const first = path.split("/")[0].toLowerCase();
    const hasHost = path.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
    const registry = hasHost ? normalizeRegistryHost(first) : "docker.io";
    let repository = hasHost ? path.slice(first.length + 1) : path;
    if (registry === "docker.io" && !repository.includes("/")) repository = `library/${repository}`;
    return { registry, repository, tag: tagged ? name.slice(colon + 1) : "latest", ...(digest ? { digest } : {}) };
}

/** The registry an image name pulls from. An image without a host belongs to Docker Hub. */
export function registryHostForImage(image: string) {
    return resolveImageReference(image).registry;
}

/**
 * The name every image a Compute builds carries; each Server's containerd maps it to the Compute's
 * registry on `wg0`.
 */
export const COMPUTE_REGISTRY = "registry.fastploy.internal";

/**
 * The namespace of the Compute registry's shared repositories, such as `fastploy/postgres`: Fastploy's own images,
 * which every Server may pull and only the control plane pushes (agent/internal/registry, `SharedNamespace`). An App's
 * repository is its ID, which never holds a slash.
 */
export const COMPUTE_REGISTRY_SHARED = "fastploy";

/**
 * Whether an image names a Compute's own registry, which holds every App's builds: by its name
 * `registry.fastploy.internal`, or by the address its Servers reach it at (`Compute.registryHost`), on any port.
 * Servers pull from it with the registry's own credentials, so an App must never name it.
 */
export function namesComputeRegistry(image: string, computeRegistryHost: string | null | undefined) {
    const hostname = (host: string) => host.replace(/:\d+$/, "");
    const host = hostname(registryHostForImage(image));
    const computeHost = hostname(normalizeRegistryHost(computeRegistryHost));
    return host === COMPUTE_REGISTRY || (!!computeHost && host === computeHost);
}

/** Whether a connection's host, and namespace when it has one, covers the image. */
export function registryConnectionCovers(registryHost: string, image: string) {
    const { registry, repository } = resolveImageReference(image);
    const scope = normalizeRegistryHost(registryHost);
    const path = `${registry}/${repository.toLowerCase()}`;
    return path === scope || path.startsWith(`${scope}/`);
}

type MatchableConnection = { registryHost: string; createdAt: Date | string };

/**
 * The connection that can pull this image: the most specific one (`ghcr.io/acme` before `ghcr.io`), then the
 * oldest, so the same connections always pick the same one.
 */
export function findRegistryConnectionForImage<T extends MatchableConnection>(connections: T[], image: string) {
    if (!image.trim()) return undefined;
    return connections
        .filter(({ registryHost }) => registryConnectionCovers(registryHost, image))
        .sort(
            (a, b) =>
                normalizeRegistryHost(b.registryHost).length - normalizeRegistryHost(a.registryHost).length ||
                new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
        )[0];
}

/**
 * Fastploy's own public images, such as the PostgreSQL template's. Anyone can pull them, so an Organization's
 * Registry connection never does unless the App names it: a revoked token must not stop its databases, and deleting
 * the connection must not wait on them.
 */
const FASTPLOY_PUBLIC_IMAGES = ["ghcr.io/fastploy/postgres", "ghcr.io/fastploy/backup-runner"];

function isFastployPublicImage(image: string) {
    return FASTPLOY_PUBLIC_IMAGES.some((scope) => registryConnectionCovers(scope, image));
}

type PullingApp = {
    containerImageSource?: string | null;
    containerRegistryConnectionId?: string | null;
    containerRegistryUsername?: string | null;
};

/**
 * The connection that pulls an App's image: the one chosen for the App, none when the App has credentials of
 * its own or runs a Fastploy public image, otherwise the best match for the image at the time.
 */
export function pullConnectionForApp<T extends MatchableConnection & { id: string }>(
    app: PullingApp,
    connections: T[],
) {
    if (app.containerRegistryConnectionId)
        return connections.find(({ id }) => id === app.containerRegistryConnectionId);
    const image = app.containerImageSource ?? "";
    if (app.containerRegistryUsername != null || isFastployPublicImage(image)) return undefined;
    return findRegistryConnectionForImage(connections, image);
}
