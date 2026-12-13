/**
 * Deployment and build logs are stored exactly as Fastploy and the Compute wrote them. This turns a
 * stored line into what someone who never looks inside a Server reads: Fastploy's own lines and build
 * steps, without registry names or internal addresses. Returns `undefined` for lines that only
 * matter when debugging; the raw stream stays one switch away.
 */
export function friendlyDeploymentLog(message: string): string | undefined {
    const friendly = friendlyFastployLine(message);
    return friendly === undefined ? undefined : withoutInternals(friendly);
}

const REGISTRY_HOST = String.raw`(?:registry\.fastploy\.internal|\d{1,3}(?:\.\d{1,3}){3}:5000|fastploy-registry)`;
/** A request to the registry, such as a blob upload a push makes; read as an image name, it would leave a mangled URL. */
const REGISTRY_URL = new RegExp(`https?://${REGISTRY_HOST}/(?:[^\\s"]*[^\\s":,.])?`, "g");
const BUILT_IMAGE = new RegExp(`"?${REGISTRY_HOST}/[\\w.-]+(?::[\\w.-]+)?(?:@sha256:[0-9a-f]+)?"?`, "g");
const REGISTRY = new RegExp(REGISTRY_HOST, "g");
const DIGEST = /@sha256:[0-9a-f]{12,}/g;
/** The Compute's own addresses: 10.42.0.0/16 for Replicas, 10.43.0.0/16 for private addresses. */
const CLUSTER_IP = String.raw`\b10\.4[23]\.\d{1,3}\.\d{1,3}`;
/** A Health Check's URL, like `"http://10.42.0.8:3000/health"`: what it asked, without the Replica's address. */
const CLUSTER_URL = new RegExp(String.raw`"?https?://${CLUSTER_IP}(?::(\d+))?(/[^\s"]*)?"?`, "g");
const CLUSTER_IP_PORT = new RegExp(String.raw`${CLUSTER_IP}:(\d+)\b`, "g");
const CLUSTER_IP_ONLY = new RegExp(String.raw`${CLUSTER_IP}\b`, "g");

function describeClusterUrl(_url: string, port: string | undefined, path: string | undefined) {
    return port ? `${path ?? "/"} on port ${port}` : (path ?? "an internal address");
}

/** Names that only exist inside the Compute; what is left still reads as a sentence. */
function withoutInternals(text: string) {
    return text
        .replace(REGISTRY_URL, "the Fastploy registry")
        .replace(BUILT_IMAGE, "the App's image")
        .replace(REGISTRY, "the Fastploy registry")
        .replace(CLUSTER_URL, describeClusterUrl)
        .replace(CLUSTER_IP_PORT, "port $1")
        .replace(CLUSTER_IP_ONLY, "an internal address")
        .replace(DIGEST, "");
}

/** Fastploy's own lines, where they name the IDs behind a step. */
const FASTPLOY_LINES: [RegExp, (match: RegExpMatchArray) => string | undefined][] = [
    [/^Deployment \S+ for App \S+$/, () => "Deployment started."],
    // Said before the Deployment knows whether it reuses an earlier build's image or builds one.
    [/^Latest remote git hash: ([0-9a-f]{7})[0-9a-f]*$/, (match) => `Deploying commit ${match[1]}.`],
    [/^Build b[0-9a-f]{12} queued\.$/, () => "Build queued."],
    [/^Build Server pinned to: /, () => "Building on the Server chosen in the build settings."],
    [/^\[ERROR\] Build b[0-9a-f]{12} failed: (.*)$/, (match) => `[ERROR] ${match[1]}`],
    [/^Starting deployment with output from build /, () => "Deploying the image this Build produced…"],
    [/^ > importing cache manifest from /, () => undefined],
];

/** Marks a Build step, e.g. `▸ npm install`; the log shows each step once. */
export const BUILD_STEP_MARK = "▸ ";

/** BuildKit's `#<step> …` lines: layer downloads, the cache (a first build finds none) and image export are bookkeeping. */
const BUILDKIT_LINE = /^#\d+ (.*)$/;
const OWN_TIMESTAMP = /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s*/;
const BUILDKIT_OUTPUT = /^\d+\.\d+(?: (.*))?$/;
const BUILDKIT_BOOKKEEPING =
    /^(?:DONE|CACHED|\.\.\.|resolve |docker-image:\/\/|load build definition|transferring |loading \.|exporting |pushing |writing image|naming to|\[auth\]|extracting |sha256:|mkdir |mkfile |copy |create mise config|importing cache manifest |ERROR: failed to configure registry cache importer: .*: not found$)/;

/** What the App's own commands printed, under the step that ran them. */
function friendlyBuildKitLine(text: string): string | undefined {
    const output = text.match(BUILDKIT_OUTPUT);
    // The log already has a time column; a build tool's own timestamp would only repeat it.
    if (output) return (output[1] ?? "").replace(OWN_TIMESTAMP, "");
    if (BUILDKIT_BOOKKEEPING.test(text)) return undefined;
    return text.startsWith("ERROR") ? text : `${BUILD_STEP_MARK}${text}`;
}

function friendlyFastployLine(message: string): string | undefined {
    const buildKit = message.match(BUILDKIT_LINE);
    if (buildKit) return friendlyBuildKitLine(buildKit[1] ?? "");
    for (const [pattern, describe] of FASTPLOY_LINES) {
        const match = message.match(pattern);
        if (match) return describe(match);
    }
    return message;
}
