import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import type { FileStackSummary, StackDeploymentStatus } from "@/shared/model/stack-api.model";
import { type Api, api } from "../api";
import { type Command, confirm, flag, type Input, text } from "../command";
import type { CliContext } from "../context";
import { CliError, stageExitCode } from "../errors";
import { environmentFlag, linkedStack } from "../workspace";
import { deployed, planAndApply } from "./deploy";
import { ENVIRONMENT_OPTION, linkedService } from "./logs";

type Deployment = OutputOf<typeof v1Contracts.getDeployment>;
type DeploymentParams = { appId: string; deploymentId: string };

const RAN = new Set(["DEPLOYED", "SHUTDOWN"]);
/** A restart of a stopped service ends at once, with nothing to start. */
const FINISHED = new Set(["DEPLOYED", "ERROR", "SHUTDOWN", "CANCELLED"]);
const POLL_MS = 3_000;
/** How long a Deployment just started may answer 404 before following it fails: its start may still be on its way. */
const NOT_FOUND_GRACE_MS = 30_000;

function describe(item: Deployment) {
    return `${item.image ?? item.gitCommit?.slice(0, 7) ?? item.deploymentId} from ${item.createdAt.toISOString()}`;
}

export function named(item: Deployment, wanted: string) {
    return (
        item.deploymentId === wanted ||
        (wanted.length >= 7 && !!item.gitCommit?.startsWith(wanted)) ||
        item.image === wanted ||
        !!item.image?.endsWith(`:${wanted}`)
    );
}

/**
 * After a rollout that never became ready, the newest before the latest one that ran is the Deployment still serving.
 */
function rollbackTarget(name: string, history: Deployment[], wanted?: string) {
    // A restart lists the running Deployment again, under the same ID: that one is never a step back.
    const earlier = history
        .slice(1)
        .filter(({ status }) => RAN.has(status))
        .filter(
            ({ deploymentId }, index, all) =>
                deploymentId !== history[0].deploymentId &&
                all.findIndex((item) => item.deploymentId === deploymentId) === index,
        );
    const target = wanted ? earlier.find((item) => named(item, wanted)) : earlier[0];
    if (target) return target;
    if (!wanted || !earlier.length)
        throw new CliError(`${name} has no earlier Deployment to roll back to.`, "not_found");
    const choices = earlier.map(({ deploymentId, gitCommit, image, createdAt }) => ({
        deploymentId,
        gitCommit,
        image,
        createdAt,
    }));
    throw new CliError(
        `No earlier Deployment of ${name} matches ${wanted}. Choose one of: ${earlier.map(describe).join(", ")}.`,
        "not_found",
        1,
        { choices },
    );
}

async function follow(
    context: CliContext,
    client: Api,
    what: string,
    params: DeploymentParams,
    minutes: number,
    logs: string,
) {
    const started = context.now();
    const deadline = started + minutes * 60_000;
    for (;;) {
        const deployment = await client.call(v1Contracts.getDeployment, { params }).catch((error: unknown) => {
            if (error instanceof CliError && error.code === "not_found" && context.now() - started < NOT_FOUND_GRACE_MS)
                return undefined;
            throw error;
        });
        if (deployment && FINISHED.has(deployment.status)) return deployment;
        if (context.now() > deadline)
            throw new CliError(`${what} did not finish within ${minutes} minutes. Follow it with ${logs}.`, "timeout");
        await context.sleep(POLL_MS);
    }
}

function waitMinutes(input: Input) {
    const minutes = Number(text(input, "timeout") ?? 15);
    if (!(minutes > 0)) throw new CliError("--timeout takes a number of minutes.");
    return minutes;
}

async function failed(client: Api, params: DeploymentParams, deployment: Deployment, what: string, data: object) {
    const { logs } = await client.call(v1Contracts.getDeploymentLogs, { params, query: { tailLines: 30 } });
    const { status, errorMessage, failedStage } = deployment;
    return {
        data: { ...data, status, errorMessage, failedStage, log: logs.split("\n").filter(Boolean) },
        text: `${what} failed${errorMessage ? `: ${errorMessage}` : "."}\n${logs}`,
        exitCode: stageExitCode(failedStage),
    };
}

const WAIT_OPTIONS = {
    options: { "no-wait": { type: "boolean" }, timeout: { type: "string" } },
    help: { timeout: "Minutes to wait (15)" },
} satisfies Pick<Command, "options" | "help">;

const releaseName = ({ commitSha, id }: StackDeploymentStatus) => commitSha?.slice(0, 7) ?? id;

/** Otherwise the newest finished one of another commit than the one that runs now. */
function environmentTarget(name: string, history: StackDeploymentStatus[], wanted?: string) {
    const [current, ...older] = history.filter(({ status }) => status === "DEPLOYED");
    const earlier = older.filter(
        ({ commitSha }, index, all) =>
            commitSha !== current?.commitSha && all.findIndex((item) => item.commitSha === commitSha) === index,
    );
    const target = wanted
        ? earlier.find(({ id, commitSha }) => id === wanted || (wanted.length >= 7 && !!commitSha?.startsWith(wanted)))
        : earlier[0];
    if (target) return target;
    if (!wanted || !earlier.length)
        throw new CliError(`${name} has no earlier deployment to roll back to.`, "not_found");
    throw new CliError(
        `No earlier deployment of ${name} matches ${wanted}. Choose one of: ${earlier.map(releaseName).join(", ")}.`,
        "not_found",
        1,
        { choices: earlier.map(({ id, commitSha, finishedAt }) => ({ id, commitSha, finishedAt })) },
    );
}

/** Every image service at the digest it ran then. Variables stay as they are now. */
async function rollbackEnvironment(context: CliContext, input: Input) {
    const client = api(context);
    const { stack } = await linkedStack(context, client, text(input, "environment"));
    const history = await client.call(v1Contracts.listStackDeployments, {
        params: { stackId: stack.id },
        query: { limit: 50 },
    });
    const release = environmentTarget(stack.environment.name, history, text(input, "to"));
    if (flag(input, "dry-run"))
        return {
            data: { environment: stack.environment.name, rollBackTo: release.id, commit: release.commitSha },
            text: `fastploy rollback would deploy ${releaseName(release)} to ${stack.environment.name} again.`,
        };
    const target = { stack, environment: environmentFlag(input, stack) };
    context.log(`Rolling ${stack.environment.name} back to ${releaseName(release)}.`);
    const outcome = await planAndApply(context, client, target, input, {
        release: { stackDeploymentId: release.id },
        reason: "rollback",
    });
    return deployed(context, client, target, input, outcome);
}

export const rollback: Command = {
    name: "rollback",
    changes: true,
    summary:
        "Deploy an earlier deployment again: of the whole Environment, with the commit and images it ran, or with a service, that service's earlier Deployment with its settings and variables",
    usage: "[service]",
    options: {
        ...ENVIRONMENT_OPTION.options,
        to: { type: "string" },
        "dry-run": { type: "boolean" },
        ...WAIT_OPTIONS.options,
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        to: "What to go back to: for the Environment, a deployment's ID or commit; for a service, a Deployment ID, commit or image tag. Otherwise the one before the latest",
        "dry-run": "Name what it would go back to, and change nothing",
        "no-wait": "Return once the rollback starts",
        timeout: "Minutes to wait (15 for a service, 30 for the Environment)",
    },
    async run(context, input) {
        if (!input.positionals[0]) return rollbackEnvironment(context, input);
        const { client, stack, service } = await linkedService(context, input);
        const minutes = waitMinutes(input);
        const history = await client.call(v1Contracts.listDeployments, { params: { appId: service.appId } });
        const target = rollbackTarget(service.name, history, text(input, "to"));
        if (flag(input, "dry-run"))
            return {
                data: {
                    service: service.name,
                    rollBackTo: target.deploymentId,
                    commit: target.gitCommit,
                    image: target.image,
                },
                text: `fastploy rollback ${service.name} would deploy ${describe(target)} again.`,
            };
        const { deploymentId } = await client.call(v1Contracts.rollbackDeployment, {
            params: { appId: service.appId, deploymentId: target.deploymentId },
        });
        const data = {
            service: service.name,
            deploymentId,
            rolledBackTo: target.deploymentId,
            commit: target.gitCommit,
            image: target.image,
        };
        if (flag(input, "no-wait"))
            return { data, text: `Rolling ${service.name} back to ${describe(target)}: ${deploymentId}` };
        const params = { appId: service.appId, deploymentId };
        const what = `The rollback of ${service.name}`;
        const logs = `fastploy logs ${service.name} --deployment${environmentFlag(input, stack)}`;
        const ended = await follow(context, client, what, params, minutes, logs);
        if (ended.status === "DEPLOYED")
            return { data: { ...data, status: ended.status }, text: `${service.name} runs ${describe(target)} again.` };
        return failed(client, params, ended, what, data);
    },
};

export const restart: Command = {
    name: "restart",
    changes: true,
    summary: "Restart a service with the same image, settings and variables, and wait until it runs again",
    usage: "[service]",
    options: { ...ENVIRONMENT_OPTION.options, ...WAIT_OPTIONS.options },
    help: { ...ENVIRONMENT_OPTION.help, "no-wait": "Return once the restart has begun", ...WAIT_OPTIONS.help },
    async run(context, input) {
        const { client, stack, service } = await linkedService(context, input);
        const minutes = waitMinutes(input);
        // The restart rolls the running Deployment out again; its status says how that ends.
        const { deploymentId } = await client.call(v1Contracts.restartApp, { params: { appId: service.appId } });
        const data = { service: service.name, deploymentId };
        const logs = `fastploy logs ${service.name} --deployment${environmentFlag(input, stack)}`;
        if (flag(input, "no-wait"))
            return { data, text: `Restarting ${service.name}. ${logs} shows how the new replicas start.` };
        const params = { appId: service.appId, deploymentId };
        const what = `The restart of ${service.name}`;
        const ended = await follow(context, client, what, params, minutes, logs);
        if (ended.status === "DEPLOYED")
            return { data: { ...data, status: ended.status }, text: `${service.name} runs again.` };
        if (ended.status === "SHUTDOWN")
            return {
                data: { ...data, status: ended.status },
                text: `${service.name} is stopped, so the restart started no replicas. Start it in the dashboard.`,
                exitCode: 1,
            };
        return failed(client, params, ended, what, data);
    },
};

function storeCommand(input: Input, stack: FileStackSummary, name: string, rotate: boolean) {
    const secret = `FASTPLOY_DEPLOY_HOOK_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
    const options = `${environmentFlag(input, stack)}${rotate ? " --rotate" : ""}`;
    return `fastploy deploy-hook ${name}${options} --print | gh secret set ${secret}`;
}

export const deployHook: Command = {
    name: "deploy-hook",
    changes: true,
    summary:
        "Say whether a service has a Deploy hook, or with --print make one: a URL that deploys it on a POST from any CI or tool, without a key. A call builds its branch's newest commit, or with &tag= deploys that image tag. Fastploy shows a URL only when it makes it",
    usage: "[service]",
    options: { ...ENVIRONMENT_OPTION.options, rotate: { type: "boolean" }, print: { type: "boolean" } },
    help: {
        ...ENVIRONMENT_OPTION.help,
        rotate: "Replace the URL; the current one stops deploying",
        print: "Make the URL and print only it, for a pipe into a secret store such as gh secret set; not with --json",
    },
    async run(context, input) {
        const print = flag(input, "print");
        // A failure with --json prints its JSON on standard output, which a pipe would store as the secret.
        if (print && context.json)
            throw new CliError("--print prints only the URL, for a pipe; run it without --json.");
        const { client, stack, service } = await linkedService(context, input);
        const rotate = flag(input, "rotate");
        const params = { appId: service.appId };
        if (!print && !rotate) {
            const { exists } = await client.call(v1Contracts.getDeployHook, { params });
            const store = storeCommand(input, stack, service.name, exists);
            const text = exists
                ? `${service.name} has a Deploy hook URL. Fastploy shows a URL only when it makes it; to store a new one as a CI secret, which stops the current one: ${store}`
                : `${service.name} has no Deploy hook URL yet. Make one and store it as a CI secret without printing it: ${store}`;
            return { data: { service: service.name, exists, store }, text };
        }
        const question = `Replace the Deploy hook URL of ${service.name}? The current URL stops deploying.`;
        if (rotate) await confirm(context, question, { service: service.name });
        const { url } = await client.call(v1Contracts.issueDeployHook, {
            params,
            query: rotate ? { rotate: "true" } : {},
        });
        const replace = storeCommand(input, stack, service.name, true);
        if (!print)
            return {
                data: { service: service.name, rotated: true, store: replace },
                text: `${service.name} has a new Deploy hook URL; the old one no longer deploys. The CLI did not print it; to store a new one as a CI secret: ${replace}`,
            };
        // Whoever has the URL can deploy, so it goes only where --print sends it, never into a JSON document.
        if (!url)
            throw new CliError(
                `${service.name} already has a Deploy hook URL, and Fastploy shows a URL only when it makes it. To replace it, which stops the current one: ${replace}`,
            );
        context.print(url);
        return { data: undefined, text: "" };
    },
};
