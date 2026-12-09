import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import type { FileStackSummary } from "@/shared/model/stack-api.model";
import { stackPath } from "@/shared/utils/dashboard-paths.utils";
import { ReplicaLogCursor } from "@/shared/utils/replica-log-cursor";
import { type Api, api } from "../api";
import { type Command, choose, flag, type Input, text } from "../command";
import type { CliContext } from "../context";
import { CliError } from "../errors";
import { runLog } from "../runs";
import { environmentFlag, linkedStack } from "../workspace";

type Logs = OutputOf<typeof v1Contracts.getAppLogs>;
type LogQuery = { lines: number; since?: string };

export const ENVIRONMENT_OPTION = {
    options: { environment: { type: "string" } },
    help: { environment: "Another Environment of the linked Project" },
} satisfies Pick<Command, "options" | "help">;

export async function linkedService(context: CliContext, input: Input) {
    const client = api(context);
    const { stack } = await linkedStack(context, client, text(input, "environment"));
    return { client, stack, service: await pickService(context, client, stack, input.positionals[0]) };
}

/**
 * A name the file does not have may be an App of the Environment made outside the file, such as by `db create` or in
 * the dashboard, which commands reach too.
 */
async function pickService(context: CliContext, client: Api, stack: FileStackSummary, wanted?: string) {
    const services = stack.services.map((item) => ({ ...item, id: item.appId }));
    const named = !wanted || services.some((item) => item.id === wanted || item.name === wanted);
    const outside = named ? [] : await appsOutsideTheFile(client, stack);
    return choose(context, [...services, ...outside], {
        what: "service",
        how: "by its name as the first argument",
        wanted,
    });
}

async function appsOutsideTheFile(client: Api, stack: FileStackSummary) {
    const inFile = new Set(stack.services.map(({ appId }) => appId));
    const apps = await client.call(v1Contracts.listApps, { query: { projectId: stack.projectId } });
    return apps
        .filter((app) => app.environmentId === stack.environmentId && !inFile.has(app.id))
        .map((app) => ({
            id: app.id,
            appId: app.id,
            name: app.name,
            appType: app.appType,
            urls: [],
            addresses: [],
            alerts: [],
        }));
}

/** Replicas come and go, and a line says which one printed it. */
function lines({ logs }: Logs) {
    return logs.flatMap(({ replica, logs: output }) =>
        output
            .split("\n")
            .filter(Boolean)
            .map((line) => `${replica} | ${line}`),
    );
}

function jsonLines(service: string, { logs }: Logs) {
    return logs.flatMap(({ replica, logs: output }) =>
        output
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.stringify({ service, replica, line })),
    );
}

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `--since 10m`, `2h`, `1d` or a date and time, as the ISO time the API takes. */
export function sinceOf(value: string | undefined, now: number) {
    if (value === undefined) return undefined;
    const relative = /^(\d+)([smhd])$/.exec(value);
    const time = relative ? now - Number(relative[1]) * UNITS[relative[2]] : Date.parse(value);
    if (Number.isNaN(time))
        throw new CliError(`--since takes a duration such as 10m, 2h or 1d, or a date and time; ${value} is neither.`);
    return new Date(time).toISOString();
}

function silence(name: string, { logs }: Logs, environment: string) {
    return logs.length
        ? `${name} has printed nothing yet.`
        : `${name} has no running replicas. fastploy logs ${name} --deployment${environment} shows its latest deployment.`;
}

async function deploymentLog(client: Api, name: string, appId: string, count: number, wanted?: string) {
    const history = await client.call(v1Contracts.listDeployments, { params: { appId } });
    const deployment = wanted ? history.find(({ deploymentId }) => deploymentId === wanted) : history[0];
    if (!deployment)
        throw new CliError(
            wanted ? `${name} has no Deployment ${wanted}.` : `${name} has not been deployed yet.`,
            "not_found",
        );
    const { logs: output } = await client.call(v1Contracts.getDeploymentLogs, {
        params: { appId, deploymentId: deployment.deploymentId },
        query: { tailLines: count },
    });
    const lines = output.split("\n").filter(Boolean);
    return {
        data: { service: name, deploymentId: deployment.deploymentId, status: deployment.status, lines },
        text: lines.join("\n"),
    };
}

export const logs: Command = {
    name: "logs",
    changes: false,
    summary: "Print a service's recent logs, or follow them",
    usage: "[service]",
    options: {
        ...ENVIRONMENT_OPTION.options,
        lines: { type: "string" },
        since: { type: "string" },
        follow: { type: "boolean", short: "f" },
        deployment: { type: "boolean" },
        "deployment-id": { type: "string" },
        run: { type: "string" },
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        lines: "How many recent lines (200)",
        since: "Only lines since then: 10m, 2h, 1d, or a date and time",
        follow: "Keep printing new lines until interrupted; with --json, one JSON document per line",
        deployment: "The log of the latest deployment instead: its build, pre-deploy step and rollout",
        "deployment-id": "The log of this earlier Deployment, by the ID fastploy status or rollback --dry-run names",
        run: "The whole output of one run of a cron job or command, by the ID fastploy cron runs lists; kept 7 days",
    },
    async run(context, input) {
        const { client, stack, service: picked } = await linkedService(context, input);
        const count = lineCount(input);
        const run = text(input, "run");
        if (run) return runLog(client, picked.name, picked.appId, run);
        const wanted = text(input, "deployment-id");
        if (flag(input, "deployment") || wanted) return deploymentLog(client, picked.name, picked.appId, count, wanted);
        const since = sinceOf(text(input, "since"), context.now());
        const recent: LogQuery = since ? { lines: count, since } : { lines: count };
        const params = { appId: picked.appId };
        if (flag(input, "follow")) return followLogs(context, client, { name: picked.name, params }, recent);
        const result = await client.call(v1Contracts.getAppLogs, { params, query: recent });
        const printed = lines(result);
        const quiet = printed.length ? undefined : silence(picked.name, result, environmentFlag(input, stack));
        return { data: { service: picked.name, lines: printed }, text: quiet ?? printed.join("\n") };
    },
};

function lineCount(input: Input) {
    const count = Number(text(input, "lines") ?? 200);
    if (!(count > 0 && count <= 5000)) throw new CliError("--lines takes a number from 1 to 5000.");
    return count;
}

async function followLogs(
    context: CliContext,
    client: Api,
    service: { name: string; params: { appId: string } },
    recent: LogQuery,
): Promise<never> {
    const format = context.json ? (result: Logs) => jsonLines(service.name, result) : lines;
    const cursors = new Map<string, ReplicaLogCursor>();
    let query: LogQuery & { after?: string } = recent;
    for (;;) {
        const result = await client.call(v1Contracts.getAppLogs, { params: service.params, query });
        for (const line of format(unseen(cursors, result))) context.print(line);
        await context.sleep(2000);
        query = { ...recent, after: resumeAt(cursors) };
    }
}

/**
 * By the times the Agent puts on lines, so a line read again at the boundary prints once. A restarted Replica keeps its
 * ID and the Agent sends what the previous run wrote since `after` too, so the cursor prints the end of that run once
 * and goes on.
 */
function unseen(cursors: Map<string, ReplicaLogCursor>, result: Logs): Logs {
    const known = new Map(cursors);
    cursors.clear();
    return {
        ...result,
        logs: result.logs.map((entry) => {
            const cursor = known.get(entry.replica) ?? new ReplicaLogCursor();
            cursors.set(entry.replica, cursor);
            return { ...entry, logs: cursor.append(entry.logs) };
        }),
    };
}

/** From each replica's last printed line, the next poll reads all lines. */
function resumeAt(cursors: Map<string, ReplicaLogCursor>) {
    const after: Record<string, string> = {};
    for (const [replica, cursor] of cursors) {
        const time = cursor.resume();
        if (time) after[replica] = time;
    }
    return JSON.stringify(after);
}

export const open: Command = {
    name: "open",
    changes: false,
    summary: "Open a service's address, or the Environment in the dashboard",
    usage: "[service]",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const client = api(context);
        const { stack } = await linkedStack(context, client, text(input, "environment"));
        const name = input.positionals[0];
        const service = name ? await pickService(context, client, stack, name) : undefined;
        const url = service ? service.urls[0] : `${context.origin}${stackPath({ ...stack, stackId: stack.id })}`;
        if (!url)
            throw new CliError(
                service?.appType === "APP"
                    ? `${name} has no public address. A service with a port gets a generated domain unless it has public: false; domains adds your own.`
                    : `${name} has no public address. public: true in fastploy.yaml lets clients outside Fastploy connect over TLS.`,
                "not_found",
            );
        const opened = !context.json && (await context.openUrl(url));
        return { data: { url }, text: opened ? `Opened ${url}` : url };
    },
};
