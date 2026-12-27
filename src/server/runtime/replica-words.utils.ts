import { formatBytes } from "@/shared/format/number";

/**
 * Each sentence puts the cause first, then the fix, on the first line; the dashboard folds the later lines under
 * "Technical details". Runtime internals never appear on the first line.
 */

const firstLine = (text?: string) => text?.trim().split("\n")[0]?.trim() ?? "";

const withTechnical = (plain: string, facts?: string) => (facts?.trim() ? `${plain}\n${facts.trim()}` : plain);

type PullContext = { image: string; server?: string; built: boolean };
type Cause = { pattern: RegExp; terminal: boolean; detail: (pull: PullContext) => string };

/** The first match wins. */
const PULL_CAUSES: Cause[] = [
    {
        pattern: /no space left on device/i,
        terminal: false,
        detail: ({ image, server }) =>
            `The Server${server ? ` ${server}` : ""} is out of disk space, so it can't download the image ${image}. Free up space on it, then deploy again.`,
    },
    {
        pattern: /InvalidImageName|invalid reference format/i,
        terminal: true,
        detail: ({ image }) => `${image} is not a valid image name. Fix the image in the App's settings.`,
    },
    {
        pattern: /may require authorization|pull access denied/i,
        terminal: true,
        detail: ({ image }) =>
            `The image ${image} does not exist, or its registry needs credentials. Check its name and tag, or add a Container Registry that can read it.`,
    },
    {
        pattern: /not found|manifest unknown/i,
        terminal: true,
        detail: ({ image, built }) =>
            built
                ? "The image Fastploy built for this App is no longer in the Compute's registry. Deploy again to rebuild it."
                : `The image ${image} does not exist. Check its name and tag.`,
    },
    {
        pattern: /\b401\b|\b403\b|unauthorized|forbidden|denied/i,
        terminal: true,
        detail: ({ image }) =>
            `The registry refused to send the image ${image}. Check that the App's Container Registry can read it.`,
    },
    {
        pattern: /i\/o timeout|no such host|connection refused|TLS handshake timeout|network is unreachable/i,
        terminal: false,
        detail: ({ image }) =>
            `The Server can't reach the registry of ${image}. Check the Server's internet connection, then deploy again.`,
    },
    {
        pattern: /\b429\b|too ?many ?requests/i,
        terminal: false,
        detail: ({ image }) =>
            `The registry of ${image} limits downloads right now. Add a Container Registry for it, or deploy again later.`,
    },
];

/** A cause without a plain name keeps the registry's `reason` behind "Technical details". */
export function pullWords(said: string, context: PullContext, reason?: string) {
    const cause = PULL_CAUSES.find(({ pattern }) => pattern.test(said));
    if (cause) return { detail: cause.detail(context), terminal: cause.terminal };
    return {
        detail: withTechnical(
            `The Server couldn't download the image ${context.image}. Check that its registry is up, then deploy again.`,
            reason,
        ),
        terminal: false,
    };
}

const EXIT_HINTS: Record<number, string> = {
    0: "An App must keep running: start its server in the foreground.",
    1: "The App exited with an error. Check the App's logs.",
    126: "Its start command cannot be run. Check that the file is executable.",
    127: "Its start command was not found. Check the App's start command.",
    137: "It was killed (SIGKILL), as a failing Health Check or running out of memory does. Check the App's logs and memory use.",
    139: "It crashed with a segmentation fault. Check the App's logs.",
    143: "It was stopped by a signal (SIGTERM). Check the App's logs.",
};

export function exitWords(exitCode?: number) {
    if (exitCode === undefined) return "A Replica stopped and keeps restarting. Check the App's logs.";
    return `A Replica stopped with exit code ${exitCode} and keeps restarting. ${EXIT_HINTS[exitCode] ?? "Check the App's logs."}`;
}

export const startCommandWords = (technical?: string) =>
    withTechnical("A Replica can't run its start command. Check the App's start command.", technical);

export const CANNOT_START_WORDS = "A Replica can't start. Deploy again to recreate its variables and files.";

export function memoryWords(limit?: string) {
    return limit
        ? `A Replica used more than its ${limit} memory limit and was restarted. Raise the App's memory limit or lower its use.`
        : "A Replica ran out of memory and was restarted. Give the App a memory limit, or add memory to its Servers.";
}

/** Whole megabytes, as the App's settings write them. */
export function bytesWords(bytes: number) {
    return bytes % 1_000_000 === 0 ? `${bytes / 1_000_000} MB` : formatBytes(bytes);
}

export type CheckShape = {
    http?: { path: string; port: number | string } | null;
    tcp?: { port: number | string } | null;
    command?: string[] | null;
};

export function checkedByWords(check?: CheckShape) {
    if (check?.http) return `HTTP ${check.http.path} on port ${check.http.port}`;
    if (check?.tcp) return `TCP port ${check.tcp.port}`;
    return check?.command ? `the command ${check.command.join(" ")}` : undefined;
}

export function checkKillWords(check: string | undefined, starting: boolean, result: string | undefined) {
    const what = check ? `its Health Check (${check})` : "its Health Check";
    const plain = starting
        ? `A Replica did not pass ${what} in time while starting, so it was restarted. Check the Health Check, and how long the App takes to start.`
        : `A Replica stopped passing ${what}, so it was restarted. Check that the App still answers it.`;
    return withTechnical(plain, result);
}

export const CHECK_RESULTS = {
    status: (code: string | number) => `The Health Check got HTTP ${code}.`,
    refused: (port?: number | string) =>
        `Nothing accepted the connection${port === undefined ? "" : ` on port ${port}`}.`,
    noAnswer: "The Health Check got no answer in time.",
    unreachable: "The Health Check could not reach the App.",
    said: (output: string) => `The Health Check said: ${firstLine(output)}`,
    commandFailed: "The Health Check command failed.",
};

export const checkPathWords = (path: string, code: string | number) =>
    `Health Check on ${path} returns ${code}. Point it at a path that returns OK.`;

export const serverErrorWords = (path: string, code: string | number) =>
    `Health Check on ${path} returns ${code}, a server error. Check the App's logs, or give the Health Check a longer Start period if the App needs longer to start.`;

export const refusedPortWords = (port: number | string) =>
    `No Replica accepts connections on port ${port}. Check that the App listens on 0.0.0.0:${port}, or change its port.`;

/** The App's own port is likelier one above the system ports, as beside sshd's 22. */
export function wrongPortWords(port: number | string, listening: string[]) {
    const ports = `${listening.length > 1 ? "ports" : "port"} ${listening.join(", ")}`;
    const likely = listening.find((other) => Number(other) >= 1024) ?? listening[0];
    return `A Replica listens on ${ports}, not ${port}. Change the App's port to ${likely}, or make the App listen on 0.0.0.0:${port}.`;
}

export const failsCheckWords = (result?: string) => withTechnical("A Replica fails its Health Check.", result);

/** The cause's plain sentence and the deadline stay on the first line, the one pages show; its facts fold below. */
export function deadlineWords(minutes: number, cause?: string) {
    const deadline = `The new Replicas did not become ready within ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
    const [plain, ...facts] = cause?.trim().split("\n") ?? [];
    return withTechnical(plain ? `${plain} ${deadline}` : deadline, facts.join("\n"));
}

type Asked = "memory" | "cpu" | "volumes";

const nameList = new Intl.ListFormat("en", { type: "conjunction" });

export type ServerReasonKey =
    | "MEMORY"
    | "CPU"
    | "MEMORY_SIZE"
    | "CPU_SIZE"
    | "TOO_MANY"
    | "BUILD_SERVER"
    | "CLOSED"
    | "NOT_READY"
    | "UNREACHABLE"
    | "LEAVING"
    | "DISK_PRESSURE"
    | "MEMORY_PRESSURE"
    | "PID_PRESSURE"
    | "VOLUME_ELSEWHERE"
    | "UNSEALED"
    | "NOT_ENTRANCE"
    | "VOLUME_ROOM"
    | "SPREAD"
    | "NO_APPS_ROLE"
    | "NO_DATABASES_ROLE"
    | "NOT_CHOSEN"
    | "TAINTED";

/** `clears` means it clears by itself, so a rollout waits for its deadline. */
const SERVER_REASONS: Record<
    ServerReasonKey,
    { says: [one: string, many: string]; fix?: string; asks?: Asked; waits?: boolean }
> = {
    MEMORY: {
        says: ["lacks free memory", "lack free memory"],
        asks: "memory",
        fix: "Lower the App's memory or Replicas, or add a Server.",
    },
    CPU: {
        says: ["lacks free CPU", "lack free CPU"],
        asks: "cpu",
        fix: "Lower the App's CPU or Replicas, or add a Server.",
    },
    MEMORY_SIZE: {
        says: ["has less memory than the App asks for", "have less memory than the App asks for"],
        asks: "memory",
        fix: "Lower the App's memory in its Scale settings, or add a larger Server.",
    },
    CPU_SIZE: {
        says: ["has fewer CPUs than the App asks for", "have fewer CPUs than the App asks for"],
        asks: "cpu",
        fix: "Lower the App's CPU in its Scale settings, or add a larger Server.",
    },
    TOO_MANY: {
        says: ["runs as many Replicas as it can", "run as many Replicas as they can"],
        fix: "Add a Server, or lower the App's Replicas.",
    },
    BUILD_SERVER: { says: ["is a Build Server, which runs only builds", "are Build Servers, which run only builds"] },
    CLOSED: {
        says: ["is closed to Apps (cordoned)", "are closed to Apps (cordoned)"],
        fix: "A cordoned Server takes Replicas again once its update or restart is done.",
        waits: true,
    },
    NOT_READY: { says: ["is not ready", "are not ready"], fix: "Check the Compute's Servers." },
    UNREACHABLE: { says: ["can't be reached", "can't be reached"], fix: "Check the Compute's Servers." },
    LEAVING: {
        says: ["is being removed from the Compute", "are being removed from the Compute"],
        fix: "Choose Keep Server on the Compute's page to stop the removal, or add a Server.",
    },
    DISK_PRESSURE: {
        says: ["is low on disk space", "are low on disk space"],
        fix: "Free up disk space on the Servers.",
    },
    MEMORY_PRESSURE: {
        says: ["is low on memory", "are low on memory"],
        fix: "Lower memory use on the Servers, or add a Server.",
    },
    PID_PRESSURE: {
        says: ["runs too many processes", "run too many processes"],
        fix: "Check what runs on the Servers.",
    },
    VOLUME_ELSEWHERE: {
        says: ["doesn't hold the App's Volumes", "don't hold the App's Volumes"],
        fix: "A Volume lives on one Server, and every App that mounts it runs there: check that Server, or make room on it.",
    },
    UNSEALED: {
        says: ["doesn't hold the App's variables yet", "don't hold the App's variables yet"],
        fix: "Fastploy hands them over by itself and then tries again.",
        waits: true,
    },
    VOLUME_ROOM: {
        says: ["lacks room for the App's new Volumes", "lack room for the App's new Volumes"],
        asks: "volumes",
        fix: "Choose smaller Volumes, delete unused ones, or add a Server.",
    },
    NOT_ENTRANCE: {
        says: [
            "takes no web traffic, so it can't answer on a port that keeps the client's address",
            "take no web traffic, so they can't answer on a port that keeps the client's address",
        ],
        fix: "Give an Apps Server the Web traffic role, or stop keeping the client's address on the App's public port.",
    },
    SPREAD: {
        says: ["already runs a Replica of this App", "already run a Replica of this App"],
        fix: "Each Replica runs on its own Server: add a Server, or lower the App's Replicas.",
    },
    NO_APPS_ROLE: {
        says: ["runs no Apps", "run no Apps"],
        fix: "Give a Server the Apps role, or add one.",
    },
    NO_DATABASES_ROLE: {
        says: ["runs no databases", "run no databases"],
        fix: "Give a Server the Databases role, or add one.",
    },
    NOT_CHOSEN: {
        says: ["is not the Server chosen for it", "are not the Server chosen for it"],
        fix: "Choose another Server for the database, or Automatic, in its settings.",
    },
    TAINTED: {
        says: ["is reserved for other work (tainted)", "are reserved for other work (tainted)"],
        fix: "Check the Compute's Servers.",
    },
};

/** "db-1 lacks free memory", for one Server in a list of choices. */
export const serverReasonSays = (name: string, reason: ServerReasonKey) => `${name} ${SERVER_REASONS[reason].says[0]}`;

/** Three at most by name, so a large Compute's sentence stays short. */
function serverNamesWords(names: string[]) {
    const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
    return `${names.length === 1 ? "Server" : "Servers"} ${nameList.format(shown)}`;
}

function serverListWords(
    entries: { names: string[]; reason: ServerReasonKey }[],
    asked: Record<Asked, string>,
    sealError?: string | null,
) {
    const said = entries.map(({ names, reason }) => {
        const words = SERVER_REASONS[reason];
        return `${serverNamesWords(names)} ${words.says[names.length === 1 ? 0 : 1]}${words.asks ? asked[words.asks] : ""}`;
    });
    const fixOf = (reason: ServerReasonKey) =>
        (reason === "UNSEALED" ? sealError : undefined) ?? SERVER_REASONS[reason].fix ?? [];
    const fixes = [...new Set(entries.flatMap(({ reason }) => fixOf(reason)))];
    return {
        detail: [`No Server can take a new Replica of this App: ${said.join("; ")}.`, ...fixes].join(" "),
        waits: entries.some(({ reason }) => SERVER_REASONS[reason].waits),
    };
}

/** Names each Server with what it lacks: room, the Apps role, or a connection. */
export function serverReasonWords(
    servers: Partial<Record<ServerReasonKey, string[]>>,
    claim: { cpuMillis: number; memoryBytes: number; newVolumeBytes?: number; sealError?: string | null },
) {
    // In the table's order, and each reason's Servers by name, so the sentence is the same in any order.
    const entries = (Object.keys(SERVER_REASONS) as ServerReasonKey[]).flatMap((reason) => {
        const names = servers[reason];
        return names?.length ? [{ names: names.toSorted(), reason }] : [];
    });
    if (entries.length === 0)
        return { detail: "No Server can take a new Replica of this App. Add a Server to the Compute.", waits: false };
    const asked = {
        memory: ` (the App asks for ${bytesWords(claim.memoryBytes)})`,
        cpu: ` (the App asks for ${claim.cpuMillis / 1000} CPU)`,
        volumes: claim.newVolumeBytes ? ` (they take ${bytesWords(claim.newVolumeBytes)})` : "",
    };
    return serverListWords(entries, asked, claim.sealError);
}
