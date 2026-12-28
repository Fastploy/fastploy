import { randomUUID } from "node:crypto";
import path from "node:path";
import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import { dateFormat } from "@/shared/format/date";
import { type FilePlan, planIsSafe, planNeedsReview, type ServicePlan } from "@/shared/model/fastploy-plan.model";
import type { FileStackSummary, StackDeploymentStatus } from "@/shared/model/stack-api.model";
import { describeStatus } from "@/shared/status/registry";
import { type Api, api } from "../api";
import { type Command, confirm, flag, type Input, text, texts } from "../command";
import type { CliContext } from "../context";
import { CliError, stageExitCode } from "../errors";
import { deployService } from "../service-deployment";
import {
    appsOutsideTheFile,
    ENVIRONMENT_OPTION,
    environmentFlag,
    git,
    linkedStack,
    readText,
    type Target,
    targetEnvironment,
    wantedEnvironment,
    withStack,
} from "../workspace";
import { issueText } from "./file";

const { formatDateTime } = dateFormat("UTC");

/** A preview of this checkout's file has no ID or commit. */
type Plan = OutputOf<typeof v1Contracts.planStack> & Partial<Pick<FilePlan, "id" | "commitSha">>;
type ApplyResult = OutputOf<typeof v1Contracts.applyPlan>;
type PlanRequest = {
    images?: Record<string, string>;
    imageTag?: string;
    release?: { stackDeploymentId: string };
};
type ApplyOptions = { idempotencyKey: string; reason?: "rollback" | "promote" };

const POLL_MS = 3000;
const TERMINAL = new Set(["DEPLOYED", "ERROR", "CANCELLED"]);
const ACTION: Record<ServicePlan["action"], string> = {
    create: "+ new      ",
    update: "~ changes  ",
    unchanged: "  unchanged",
    orphaned: "- not in the file",
    blocked: "! blocked  ",
};

const short = (sha?: string | null) => sha?.slice(0, 7) ?? "";

/** Why a service built from the repository does not build the plan's commit: "runs 1a2b3c4, no changes in web". */
const runsNote = ({ commit, folders }: NonNullable<ServicePlan["runs"]>) =>
    `runs ${short(commit)}, no changes in ${folders.map((folder) => (folder === "." ? "the repository" : folder)).join(" or ")}`;

function serviceLines(service: ServicePlan) {
    const image = service.image;
    const notes = [
        ...service.changes,
        ...(service.runs ? [runsNote(service.runs)] : []),
        ...(image && image.deploys !== image.file ? [`runs ${image.deploys}; fastploy.yaml has ${image.file}`] : []),
        ...(service.pull ? [service.pull] : []),
        ...(service.reason ? [service.reason] : []),
        ...(service.warning ? [`warning: ${service.warning}`] : []),
        ...(service.action === "orphaned"
            ? [service.hasData ? "Released when applied; its data stays unless deleted." : "Released when applied."]
            : []),
    ];
    return [`${ACTION[service.action]} ${service.service}`, ...notes.map((note) => `      ${note}`)];
}

/** Never passes a value through the agent. */
function secretsHelp(plan: Pick<Plan, "missingSecrets" | "secretSource">, environment: string) {
    return plan.missingSecrets.map(({ service, names }) =>
        plan.secretSource === "vault"
            ? `${service}: ${names.join(", ")}. Add them to the linked Zeeli Vault environment with zeeli-vault set.`
            : `${service}: ${names.join(", ")}. Run fastploy env request ${names.join(" ")} --service ${service}${environment} and send the link to a person, or set each at a terminal with fastploy env set NAME --service ${service}${environment}.`,
    );
}

function secretsMissing(plan: Plan, heading: string, environment: string) {
    const { missingSecrets, secretSource } = plan;
    return new CliError(
        `${heading}\n${secretsHelp(plan, environment).join("\n")}\nThen run fastploy deploy${environment} again.`,
        "missing_secrets",
        1,
        { missingSecrets, secretSource },
    );
}

function planText(plan: Plan, environment = "") {
    if (plan.status === "INVALID") return ["fastploy.yaml is invalid:", ...plan.issues.map(issueText)].join("\n");
    const lines = plan.services.flatMap(serviceLines);
    const secrets = secretsHelp(plan, environment);
    return [
        ...(lines.length ? lines : ["No services."]),
        ...(secrets.length ? ["", "Missing secrets:", ...secrets.map((line) => `  ${line}`)] : []),
    ].join("\n");
}

function planFailure(plan: Plan) {
    if (plan.status === "INVALID") return new CliError(planText(plan), "invalid_file", 1, { issues: plan.issues });
    const blocked = plan.services.filter(({ action }) => action === "blocked");
    if (blocked.length)
        return new CliError(
            `Fastploy refuses these changes: ${blocked.map(({ service, reason }) => `${service}: ${reason}`).join(" ")}`,
            "blocked",
            1,
            { services: blocked },
        );
    return undefined;
}

const IMAGE_OPTION = {
    options: { image: { type: "string", multiple: true }, "image-tag": { type: "string" } },
    help: {
        image: "Deploy the image CI built for a service, as SERVICE=TAG, SERVICE=@sha256:DIGEST or SERVICE=REFERENCE of the repository its image names; repeat for each",
        "image-tag":
            "Deploy this tag or @sha256:DIGEST for every service that runs an image, so none runs another version; --image wins for a service it names",
    },
} satisfies Pick<Command, "options" | "help">;

const planImages = (input: Input): PlanRequest => ({ images: imagesOf(input), imageTag: text(input, "image-tag") });

/** The server checks each against the file. */
function imagesOf(input: Input): Record<string, string> | undefined {
    const values = texts(input, "image");
    if (!values.length) return undefined;
    const images: Record<string, string> = {};
    for (const value of values) {
        const [service, reference] = [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)];
        if (!value.includes("=") || !service || !reference)
            throw new CliError(`--image takes SERVICE=TAG, such as web=${"a".repeat(7)}; ${value} is not one.`);
        if (Object.hasOwn(images, service)) throw new CliError(`--image names ${service} twice.`);
        images[service] = reference;
    }
    return images;
}

export const plan: Command = {
    name: "plan",
    changes: false,
    summary: "Show what deploying fastploy.yaml would change",
    options: { ...ENVIRONMENT_OPTION.options, local: { type: "boolean" }, ...IMAGE_OPTION.options },
    help: {
        ...ENVIRONMENT_OPTION.help,
        local: "Plan the file in this checkout instead of the one on GitHub; it cannot be applied",
        ...IMAGE_OPTION.help,
    },
    async run(context, input) {
        const client = api(context);
        const { root, stack } = await linkedStack(context, client, wantedEnvironment(input));
        let body: PlanRequest & { file?: string } = planImages(input);
        if (flag(input, "local")) {
            const file = await readText(path.join(root, stack.repository.path));
            if (file === undefined)
                throw new CliError(`${stack.repository.path} does not exist in this checkout.`, "not_found");
            body = { ...body, file };
        }
        const result: Plan = await client.call(v1Contracts.planStack, { params: { stackId: stack.id }, body });
        const source = result.commitSha ? `${stack.repository.branch} at ${short(result.commitSha)}` : "this checkout";
        return {
            data: result,
            text: `Plan for ${stack.environment.name} from ${source}:\n${planText(result, environmentFlag(wantedEnvironment(input), stack))}`,
            exitCode: planFailure(result) ? 1 : 0,
        };
    },
};

/** Fastploy deploys what GitHub has. */
function checkoutWarning(root: string, stack: FileStackSummary, commitSha?: string | null) {
    const head = git(root, ["rev-parse", "HEAD"]);
    const dirty = git(root, ["status", "--porcelain", "--", stack.repository.path]);
    if (dirty) return `${stack.repository.path} has changes that are not pushed; Fastploy deploys the file on GitHub.`;
    if (!head || !commitSha || head === commitSha) return;
    const deploying = `Deploying ${short(commitSha)}, the head of ${stack.repository.branch} on GitHub.`;
    // Ahead of GitHub, the checkout's own commits do not deploy; behind it, GitHub has commits it lacks.
    const ahead = git(root, ["merge-base", "--is-ancestor", commitSha, "HEAD"]) !== undefined;
    return ahead
        ? `${deploying} This checkout is at ${short(head)}; push first to deploy it.`
        : `${deploying} This checkout at ${short(head)} does not have it; pull to see what deploys.`;
}

function orphansToDelete(result: Plan, names: string[]) {
    const orphans = new Set(
        result.services.filter(({ action }) => action === "orphaned").map(({ service }) => service),
    );
    const unknown = names.filter((name) => !orphans.has(name));
    if (unknown.length)
        throw new CliError(
            `Only services no longer in the file can be deleted; ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not one.`,
        );
    return names;
}

type DeployedService = StackDeploymentStatus["services"][number];

/** A service's Deployment and the deployment of the Environment in the dashboard's words: "Deployed", "Failed". */
const serviceStatus = (status: string) => describeStatus("deployment", status).label;
const environmentStatus = (status: string) => describeStatus("stackDeployment", status).label;

function statusLine(service: DeployedService) {
    const live = service.addresses.filter(({ status }) => status === "ACTIVE").map(({ url }) => url);
    const detail = service.errorMessage ?? live.join(" ");
    return [
        `  ${service.name.padEnd(20)} ${serviceStatus(service.status).padEnd(10)} ${detail}`.trimEnd(),
        // An address that is not live yet says what it waits for, such as DNS at the domain's provider.
        ...service.addresses
            .filter(({ status }) => status !== "ACTIVE")
            .map(({ url, status, message }) =>
                status === "BLOCKED"
                    ? `      ${url}: ${message}`
                    : `      ${url} is not live yet${message ? `: ${message}` : "."}`,
            ),
    ];
}

/** A deployment is over once it finished and Fastploy has nothing left to do for its addresses. */
function settled(deployment: StackDeploymentStatus) {
    if (!TERMINAL.has(deployment.status)) return false;
    return (
        deployment.status !== "DEPLOYED" ||
        deployment.services.every(({ addresses }) => !addresses.some((a) => a.pending))
    );
}

/** Addresses waiting for their owner's DNS do not hold it up. */
async function follow(context: CliContext, client: Api, id: string, timeoutMinutes: number, environment = "") {
    const deadline = context.now() + timeoutMinutes * 60_000;
    const seen = new Map<string, string>();
    for (;;) {
        const deployment = await client.call(v1Contracts.getStackDeployment, { params: { deploymentId: id } });
        for (const service of deployment.services) {
            if (seen.get(service.name) !== service.status)
                context.log(`${service.name}: ${serviceStatus(service.status)}`);
            seen.set(service.name, service.status);
        }
        if (settled(deployment)) return deployment;
        if (context.now() > deadline)
            throw new CliError(
                `${TERMINAL.has(deployment.status) ? "Deployed, but its addresses are not live" : "Still deploying"} after ${timeoutMinutes} minutes. Check again with fastploy status --commit ${short(deployment.commitSha)} --wait${environment}.`,
                "timeout",
            );
        await context.sleep(POLL_MS);
    }
}

const LOG_TAIL = 20;

/** Where builds and rollouts say what went wrong. */
async function logTail(client: Api, service: DeployedService) {
    if (service.status !== "ERROR" || service.errorMessage?.startsWith("Not deployed:")) return undefined;
    const result = await client
        .call(v1Contracts.getDeploymentLogs, {
            params: { appId: service.appId, deploymentId: service.deploymentId },
            query: { tailLines: LOG_TAIL },
        })
        .catch(() => undefined);
    const lines = result?.logs.split("\n").filter(Boolean);
    return lines?.length ? lines : undefined;
}

function resultHeading(deployment: StackDeploymentStatus, environment: string, reason?: string | null) {
    const { replacedBy } = deployment;
    if (deployment.status === "CANCELLED")
        return `The deployment to ${environment} was cancelled${reason ? `: ${reason}` : "."}`;
    if (deployment.status !== "DEPLOYED")
        return `The deployment to ${environment} failed${reason ? `: ${reason}` : "."}`;
    if (!replacedBy) return `Deployed ${short(deployment.commitSha)} to ${environment}.`;
    const when = replacedBy.finishedAt ? ` on ${formatDateTime(replacedBy.finishedAt)}` : "";
    return `Deployed ${short(deployment.commitSha)} to ${environment}, since replaced by ${short(replacedBy.commitSha)}${when}, which runs now.`;
}

async function deploymentResult(client: Api, deployment: StackDeploymentStatus, environment: string, flag = "") {
    // A commit a later one replaced still deployed: a pipeline for it succeeded, and `replacedBy` says what runs.
    const deployed = deployment.status === "DEPLOYED";
    const services = await Promise.all(
        deployment.services.map(async (service) => ({ ...service, log: await logTail(client, service) })),
    );
    // A failed service says why, and which command shows its log, on its own line.
    const reason = services.some(({ errorMessage }) => errorMessage) ? undefined : deployment.errorMessage;
    // Its reason names the log command for the linked Environment; another one needs the flag too.
    const failed = flag ? services.find(({ status }) => status === "ERROR") : undefined;
    return {
        data: { ...deployment, services },
        text: [
            resultHeading(deployment, environment, reason),
            ...services.flatMap((service) => [
                ...statusLine(service),
                ...(service.log ?? []).map((line) => `      ${line}`),
            ]),
            ...(failed ? [`Read the whole log with fastploy logs ${failed.name} --deployment${flag}.`] : []),
        ].join("\n"),
        exitCode: deployed ? 0 : stageExitCode(services.find(({ failedStage }) => failedStage)?.failedStage),
    };
}

function timeout(input: Input) {
    const minutes = Number(text(input, "timeout") ?? 30);
    if (!(minutes > 0)) throw new CliError("--timeout takes a number of minutes.");
    return minutes;
}

/** Fastploy runs one deployment of an Environment at a time. */
async function afterRunningDeployment(context: CliContext, client: Api, stack: FileStackSummary, minutes: number) {
    const running = stack.latestDeployment;
    if (!running || TERMINAL.has(running.status)) return;
    context.log(`Waiting for the deployment of ${short(running.commitSha)} that started first.`);
    await follow(context, client, running.id, minutes);
}

async function applyPlan(
    context: CliContext,
    client: Api,
    target: { stack: FileStackSummary; environment: string },
    result: Plan,
    input: Input,
    options: ApplyOptions,
) {
    const { stack, environment } = target;
    const deleteOrphans = orphansToDelete(result, texts(input, "confirm-delete"));
    if (planNeedsReview(result)) {
        // Whoever confirms sees what they confirm, also when an agent reads the text instead of --json.
        if (!context.json) context.log(planText(result, environment));
        await confirm(context, `Apply these changes to ${stack.environment.name}?`, { plan: result });
    }
    const applied = await client.call(
        v1Contracts.applyPlan,
        // A preview has no ID, and is never applied: only plans of the linked branch reach here.
        { params: { planId: String(result.id) }, body: { deleteOrphans, ...options } },
        { retry: true },
    );
    if (applied.waitingForSecrets)
        throw secretsMissing(result, "The services exist now but wait for secrets:", environment);
    return applied;
}

function keptLines(plan: Plan) {
    return plan.services.flatMap(({ service, runs }) => (runs ? [`  ${service.padEnd(20)} ${runsNote(runs)}`] : []));
}

type DeployTarget = { stack: FileStackSummary; environment: string };

/**
 * Fastploy runs one deployment of an Environment at a time; when another starts in between, such as a push's, it waits
 * for that one too and plans again.
 */
export async function planAndApply(
    context: CliContext,
    client: Api,
    target: DeployTarget,
    input: Input,
    request: PlanRequest & { reason?: ApplyOptions["reason"] },
) {
    const { reason, ...body } = request;
    const options = { idempotencyKey: text(input, "idempotency-key") ?? randomUUID(), reason };
    let current = target.stack;
    for (let attempt = 1; ; attempt += 1) {
        await afterRunningDeployment(context, client, current, timeout(input));
        const result: Plan = await client.call(
            v1Contracts.planStack,
            { params: { stackId: current.id }, body },
            { retry: true },
        );
        const failure = planFailure(result);
        if (failure) throw failure;
        try {
            return { result, applied: await applyPlan(context, client, target, result, input, options) };
        } catch (error) {
            if (attempt >= 3 || !(error instanceof CliError) || error.code !== "busy") throw error;
            // Another Stack operation, such as a restart, may hold it without a deployment to wait for.
            await context.sleep(POLL_MS);
            current = await client.call(v1Contracts.getStack, { params: { stackId: current.id } });
        }
    }
}

export async function deployed(
    context: CliContext,
    client: Api,
    target: DeployTarget,
    input: Input,
    { result, applied }: { result: Plan; applied: ApplyResult },
) {
    const { stack, environment } = target;
    if (!applied.stackDeploymentId)
        return {
            data: { plan: result, deployment: null },
            text: [
                applied.changed.length
                    ? `Applied to ${applied.changed.join(", ")} while running; nothing needed a new deployment.`
                    : "Nothing to deploy: every service is up to date.",
                ...keptLines(result),
            ].join("\n"),
        };
    if (flag(input, "no-wait"))
        return {
            data: { plan: result, stackDeploymentId: applied.stackDeploymentId },
            text: `Deploying ${short(result.commitSha)} to ${stack.environment.name}. Follow it with fastploy status --commit ${short(result.commitSha)} --wait${environment}.`,
        };
    const deployment = await follow(context, client, applied.stackDeploymentId, timeout(input), environment);
    const output = await deploymentResult(client, deployment, stack.environment.name, environment);
    return { ...output, text: [output.text, ...keptLines(result)].join("\n") };
}

async function startedWith(client: Api, stack: FileStackSummary, key: string) {
    const [started] = await client.call(v1Contracts.listStackDeployments, {
        params: { stackId: stack.id },
        query: { idempotencyKey: key },
    });
    return started;
}

async function rejoin(context: CliContext, client: Api, target: DeployTarget, input: Input, id: string) {
    const { stack, environment } = target;
    if (flag(input, "no-wait")) return { data: { stackDeploymentId: id }, text: `Already deploying: ${id}.` };
    const deployment = await follow(context, client, id, timeout(input), environment);
    return deploymentResult(client, deployment, stack.environment.name, environment);
}

const WAIT_OPTIONS = {
    options: { "no-wait": { type: "boolean" }, timeout: { type: "string" }, "idempotency-key": { type: "string" } },
    help: {
        "no-wait": "Return once the deployment starts",
        timeout: "Minutes to wait (30)",
        "idempotency-key":
            "Running again with the same key, such as the commit SHA, returns the deployment the first run started instead of starting another",
    },
} satisfies Pick<Command, "options" | "help">;

export const deploy: Command = {
    name: "deploy",
    changes: true,
    summary:
        "Plan, apply and deploy fastploy.yaml, then wait until every service runs; or with a service, deploy that one with its saved changes, also one no fastploy.yaml names",
    usage: "[service]",
    options: {
        ...ENVIRONMENT_OPTION.options,
        ...IMAGE_OPTION.options,
        "confirm-delete": { type: "string", multiple: true },
        ...WAIT_OPTIONS.options,
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        ...IMAGE_OPTION.help,
        "confirm-delete": "Delete this service, which is no longer in the file, with its data; repeat for each",
        ...WAIT_OPTIONS.help,
    },
    async run(context, input) {
        if (input.positionals[0]) return deployService(context, input);
        const client = api(context);
        const { root, stack } = await linkedStack(context, client, wantedEnvironment(input));
        const target = { stack, environment: environmentFlag(wantedEnvironment(input), stack) };
        const key = text(input, "idempotency-key");
        const started = key && (await startedWith(client, stack, key));
        if (started) return rejoin(context, client, target, input, started.id);
        const outcome = await planAndApply(context, client, target, input, planImages(input));
        const warning = checkoutWarning(root, stack, outcome.result.commitSha);
        if (warning) context.log(warning);
        return deployed(context, client, target, input, outcome);
    },
};

/** Its newest that finished. */
async function running(client: Api, stack: FileStackSummary) {
    const deployments = await client.call(v1Contracts.listStackDeployments, {
        params: { stackId: stack.id },
        query: { limit: 50 },
    });
    return deployments.find(({ status }) => status === "DEPLOYED");
}

/** From a plan of the release that is never applied. */
async function promotion(client: Api, target: DeployTarget, source: FileStackSummary, release: StackDeploymentStatus) {
    const { stack, environment } = target;
    const result: Plan = await client.call(
        v1Contracts.planStack,
        { params: { stackId: stack.id }, body: { release: { stackDeploymentId: release.id } } },
        { retry: true },
    );
    const services = result.services
        .filter(({ action }) => action !== "orphaned")
        .map(({ service, action, image, runs }) => ({
            service,
            action,
            image: image?.deploys ?? null,
            commit: image ? null : (runs?.commit ?? result.commitSha ?? null),
        }));
    const heading = `fastploy promote would deploy ${short(result.commitSha)} from ${source.environment.name} to ${stack.environment.name}:`;
    return {
        data: {
            from: source.environment.name,
            to: stack.environment.name,
            commit: result.commitSha,
            services,
            plan: result,
        },
        text: [
            heading,
            ...services.map(
                ({ service, action, image, commit }) =>
                    `${ACTION[action]} ${service.padEnd(20)} ${image ?? short(commit)}`,
            ),
            ...secretsHelp(result, environment).map((line) => `Missing secrets: ${line}`),
        ].join("\n"),
        exitCode: planFailure(result) ? 1 : 0,
    };
}

export const promote: Command = {
    name: "promote",
    changes: true,
    summary:
        "Deploy what another Environment of the Project runs: its commit, and every image service at the exact digest it runs, with this Environment's own settings and secrets",
    options: {
        project: ENVIRONMENT_OPTION.options.project,
        from: { type: "string" },
        to: { type: "string" },
        "dry-run": { type: "boolean" },
        ...WAIT_OPTIONS.options,
    },
    help: {
        project: ENVIRONMENT_OPTION.help.project,
        from: "The Environment to promote, such as staging",
        to: "The Environment to deploy it to (the linked one)",
        "dry-run": "Name the commit and each service's image digest it would deploy, and change nothing",
        ...WAIT_OPTIONS.help,
    },
    async run(context, input) {
        const from = text(input, "from");
        if (!from) throw new CliError("--from names the Environment to promote, such as --from staging.", "usage");
        const client = api(context);
        const [project, to] = [text(input, "project"), text(input, "to")];
        const [{ stack }, { stack: source }] = await Promise.all([
            linkedStack(context, client, { project, environment: to }),
            linkedStack(context, client, { project, environment: from }),
        ]);
        if (source.id === stack.id) throw new CliError(`--from and --to both name ${stack.environment.name}.`, "usage");
        const release = await running(client, source);
        if (!release)
            throw new CliError(`${source.environment.name} has no finished deployment to promote.`, "not_found");
        const target = { stack, environment: environmentFlag({ project, environment: to }, stack) };
        if (flag(input, "dry-run")) return promotion(client, target, source, release);
        context.log(
            `Promoting ${short(release.commitSha)} from ${source.environment.name} to ${stack.environment.name}.`,
        );
        const outcome = await planAndApply(context, client, target, input, {
            release: { stackDeploymentId: release.id },
            reason: "promote",
        });
        return deployed(context, client, target, input, outcome);
    },
};

type OutsideService = { name: string; urls: string[] };

/** Apps the Environment runs that the file does not name, such as a database made with fastploy db create, show too. */
function summaryText(stack: FileStackSummary, environment: string, outside: OutsideService[] = []) {
    const latest = stack.latestDeployment;
    return [
        `${stack.environment.name} follows ${stack.repository.owner}/${stack.repository.name}@${stack.repository.branch}:${stack.repository.path}${stack.autoDeploy ? ", deploying on push" : ""}${stack.previews ? ", with an Environment Preview for each pull request" : ""}.`,
        latest
            ? `Latest deployment: ${environmentStatus(latest.status)} at ${short(latest.commitSha)}, ${formatDateTime(latest.createdAt)}`
            : `Not deployed yet. fastploy plan${environment} shows what deploying would create, and any missing secrets.`,
        ...(stack.queuedCommitSha
            ? [`Queued: ${short(stack.queuedCommitSha)}, pushed while it deployed; it deploys once that one ends.`]
            : []),
        ...stack.services.map((service) => `  ${service.name.padEnd(20)} ${service.urls.join(" ")}`.trimEnd()),
        ...(outside.length ? ["Not in fastploy.yaml:"] : []),
        ...outside.map((service) => `  ${service.name.padEnd(20)} ${service.urls.join(" ")}`.trimEnd()),
    ].join("\n");
}

type ServiceRun = {
    service: string;
    deploymentId: string;
    status: string;
    errorMessage?: string;
    failedStage?: string;
};
const RUN_ENDED = new Set(["DEPLOYED", "SHUTDOWN", "ERROR", "CANCELLED"]);

/** A service whose history cannot be read counts as not having one. */
async function serviceRuns(client: Api, stack: FileStackSummary, sha: string): Promise<ServiceRun[]> {
    const runs = await Promise.all(
        stack.services.map(async ({ name, appId }) => {
            const history = await client.call(v1Contracts.listDeployments, { params: { appId } }).catch(() => []);
            const run = history.find(({ gitCommit }) => gitCommit?.startsWith(sha));
            if (!run) return undefined;
            const { deploymentId, status, errorMessage, failedStage } = run;
            return { service: name, deploymentId, status, errorMessage, failedStage };
        }),
    );
    return runs.filter((run) => run !== undefined);
}

/** Exit 0 once each ran, the stage's code when one failed. */
function serviceRunsResult(sha: string, runs: ServiceRun[], environment: string) {
    const failed = runs.find(({ status }) => status === "ERROR");
    const cancelled = runs.filter(({ status }) => status === "CANCELLED").map(({ service }) => service);
    const pending = runs.some(({ status }) => !RUN_ENDED.has(status));
    const services = runs.map(({ service }) => service).join(", ");
    const how =
        "service by service (a Deploy hook, the dashboard or the REST API), not by a deployment of the Environment";
    if (failed)
        return {
            data: { commit: sha, deployment: null, services: runs },
            text: `${short(sha)} failed in ${failed.service}: ${failed.errorMessage ?? "it ended with an error."} fastploy logs ${failed.service} --deployment-id ${failed.deploymentId}${environment} shows its log.`,
            exitCode: stageExitCode(failed.failedStage),
        };
    if (cancelled.length)
        return {
            data: { commit: sha, deployment: null, services: runs },
            text: `The deployment of ${short(sha)} was cancelled in ${cancelled.join(", ")}.`,
            exitCode: 1,
        };
    return {
        data: { commit: sha, deployment: null, services: runs },
        text: `${short(sha)} ${pending ? "is deploying" : "runs"} in ${services}, deployed ${how}.`,
        exitCode: pending ? 1 : 0,
    };
}

function deploymentsOf(client: Api, stack: FileStackSummary, sha: string) {
    return client.call(v1Contracts.listStackDeployments, { params: { stackId: stack.id }, query: { commit: sha } });
}

const EXPLAIN_EVERY_MS = 60_000;

/**
 * Why a push will not deploy by itself, once the webhook had a minute to start it: its plan is not safe, or the branch
 * has moved on. Nothing while it is queued, or when this key may not plan.
 */
async function whyNotDeployed(client: Api, { id }: FileStackSummary, sha: string, environment: string) {
    try {
        const stack = await client.call(v1Contracts.getStack, { params: { stackId: id } });
        if (!stack.autoDeploy || stack.queuedCommitSha?.startsWith(sha)) return undefined;
        const head: Plan = await client.call(v1Contracts.planStack, { params: { stackId: id }, body: {} });
        if (!head.commitSha) return undefined;
        if (!head.commitSha.startsWith(sha))
            return new CliError(
                `${short(sha)} was not deployed: ${stack.repository.branch} is at ${short(head.commitSha)} on GitHub, and Fastploy deploys its newest push. Follow that one with fastploy status --commit ${short(head.commitSha)} --wait${environment}.`,
                "not_deployed",
            );
        if (planIsSafe(head)) return undefined;
        return planFailure(head) ?? secretsMissing(head, `${short(sha)} waits for secrets:`, environment);
    } catch (error) {
        if (error instanceof CliError) return undefined;
        throw error;
    }
}

/** Fails the wait with that reason, asked for at most once a minute. */
function explainer(context: CliContext, client: Api, stack: FileStackSummary, sha: string, environment: string) {
    let next = context.now() + EXPLAIN_EVERY_MS;
    return async () => {
        if (context.now() < next) return;
        const reason = await whyNotDeployed(client, stack, sha, environment);
        if (reason) throw reason;
        next = context.now() + EXPLAIN_EVERY_MS;
    };
}

async function waitForCommit(
    context: CliContext,
    client: Api,
    stack: FileStackSummary,
    sha: string,
    input: Input,
): Promise<StackDeploymentStatus | ServiceRun[]> {
    const minutes = timeout(input);
    const deadline = context.now() + minutes * 60_000;
    const environment = environmentFlag(wantedEnvironment(input), stack);
    const explain = explainer(context, client, stack, sha, environment);
    for (let first = true; ; first = false) {
        const [deployment] = await deploymentsOf(client, stack, sha);
        const left = Math.max((deadline - context.now()) / 60_000, 0);
        if (deployment) return follow(context, client, deployment.id, left, environment);
        const runs = await serviceRuns(client, stack, sha);
        if (runs.length > 0 && runs.every(({ status }) => RUN_ENDED.has(status))) return runs;
        if (first && !stack.autoDeploy && runs.length === 0)
            context.log(`${stack.environment.name} applies plans on request: someone must deploy ${short(sha)}.`);
        if (context.now() > deadline)
            throw new CliError(`${short(sha)} was not deployed within ${minutes} minutes.`, "timeout");
        if (runs.length === 0) await explain();
        await context.sleep(POLL_MS);
    }
}

async function notDeployed(client: Api, stack: FileStackSummary, sha: string, environment: string) {
    const runs = await serviceRuns(client, stack, sha);
    if (runs.length > 0) return serviceRunsResult(sha, runs, environment);
    return {
        data: { commit: sha, deployment: null },
        text: `${short(sha)} has not been deployed. ${notDeployedHint(stack, environment)}`,
        exitCode: 1,
    };
}

function notDeployedHint(stack: FileStackSummary, environment: string) {
    return stack.autoDeploy
        ? `${stack.environment.name} deploys a push once its plan is safe; fastploy plan${environment} shows whether it waits for secrets or a blocked change.`
        : `${stack.environment.name} applies plans on request: fastploy deploy${environment} deploys the head of ${stack.repository.branch}.`;
}

async function servicesWithoutFile(client: Api, target: Target) {
    const services = (await appsOutsideTheFile(client, target)).map(({ id: _, ...service }) => service);
    const { name, slug } = target.environment;
    return {
        data: { projectId: target.projectId, environment: { name, slug }, services },
        text: [
            `${name} does not follow a fastploy.yaml.`,
            ...services.map((service) => `  ${service.name.padEnd(20)} ${service.urls.join(" ")}`.trimEnd()),
        ].join("\n"),
    };
}

export const status: Command = {
    name: "status",
    changes: false,
    summary: "Show the services, their addresses and the latest deployment; with --commit, whether it runs",
    options: {
        ...ENVIRONMENT_OPTION.options,
        commit: { type: "string" },
        wait: { type: "boolean" },
        timeout: { type: "string" },
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        commit: "A commit SHA, or HEAD; exits 0 only when it deployed everywhere, also if a later commit has replaced it",
        wait: "Wait until the commit is deployed or fails",
        timeout: "Minutes to wait (30)",
    },
    async run(context, input) {
        const client = api(context);
        const commit = text(input, "commit");
        const target = await targetEnvironment(context, client, wantedEnvironment(input));
        if (!target.stack && !commit) return servicesWithoutFile(client, target);
        const { root, stack } = withStack(target);
        const environment = environmentFlag(wantedEnvironment(input), stack);
        if (!commit) {
            const outside = (await appsOutsideTheFile(client, target)).map(({ id: _, ...service }) => service);
            return { data: { ...stack, outsideTheFile: outside }, text: summaryText(stack, environment, outside) };
        }
        const sha = commit === "HEAD" ? git(root, ["rev-parse", "HEAD"]) : commit.toLowerCase();
        if (!sha || !/^[0-9a-f]{7,40}$/.test(sha)) throw new CliError("--commit takes a commit SHA or HEAD.");
        if (flag(input, "wait")) {
            const outcome = await waitForCommit(context, client, stack, sha, input);
            return Array.isArray(outcome)
                ? serviceRunsResult(sha, outcome, environment)
                : deploymentResult(client, outcome, stack.environment.name, environment);
        }
        const [deployment] = await deploymentsOf(client, stack, sha);
        if (!deployment) return notDeployed(client, stack, sha, environment);
        if (!TERMINAL.has(deployment.status))
            return {
                data: deployment,
                text: `${short(sha)} is deploying: ${environmentStatus(deployment.status)}.`,
                exitCode: 1,
            };
        return deploymentResult(client, deployment, stack.environment.name, environment);
    },
};
