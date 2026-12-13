import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import type { Api } from "./api";
import { type Command, flag, type Input, type Result, text } from "./command";
import type { CliContext } from "./context";
import { CliError, stageExitCode } from "./errors";
import { linkedService } from "./workspace";

export type Deployment = OutputOf<typeof v1Contracts.getDeployment>;
type DeploymentParams = { appId: string; deploymentId: string };

/** A restart of a stopped service ends at once, with nothing to start. */
const FINISHED = new Set(["DEPLOYED", "ERROR", "SHUTDOWN", "CANCELLED"]);
const POLL_MS = 3_000;
/** How long a Deployment just started may answer 404 before following it fails: its start may still be on its way. */
const NOT_FOUND_GRACE_MS = 30_000;

/** A Deployment as the API answers its start. */
type Started = OutputOf<typeof v1Contracts.deployApp>;

/** Why a Deployment that just started waits, as when its Server is offline: Fastploy tries it again. */
export function waiting({ errorMessage }: Started) {
    return errorMessage ? ` It waits: ${errorMessage} Fastploy tries again.` : "";
}

/** The same for `--json`: its status, and `waiting` with the reason while Fastploy tries it again. */
export function startedData({ status, errorMessage }: Started) {
    return { status, ...(errorMessage && { waiting: errorMessage }) };
}

export async function follow(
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

export function waitMinutes(input: Input, otherwise = 15) {
    const minutes = Number(text(input, "timeout") ?? otherwise);
    if (!(minutes > 0)) throw new CliError("--timeout takes a number of minutes.");
    return minutes;
}

export async function failed(
    client: Api,
    params: DeploymentParams,
    deployment: Deployment,
    what: string,
    data: object,
) {
    const { logs } = await client.call(v1Contracts.getDeploymentLogs, { params, query: { tailLines: 30 } });
    const { status, errorMessage, failedStage } = deployment;
    return {
        data: { ...data, status, errorMessage, failedStage, log: logs.split("\n").filter(Boolean) },
        text: `${what} failed${errorMessage ? `: ${errorMessage}` : "."}\n${logs}`,
        exitCode: stageExitCode(failedStage),
    };
}

export const WAIT_OPTIONS = {
    options: { "no-wait": { type: "boolean" }, timeout: { type: "string" } },
    help: { timeout: "Minutes to wait (15)" },
} satisfies Pick<Command, "options" | "help">;

/** What only a deployment of the whole file takes. */
const FILE_ONLY = ["image", "image-tag", "confirm-delete", "idempotency-key"];

/** With the changes saved for it: its branch's newest commit, or its image. It reads no fastploy.yaml. */
export async function deployService(context: CliContext, input: Input): Promise<Result> {
    const refused = FILE_ONLY.filter((name) => input.values[name] !== undefined);
    if (refused.length)
        throw new CliError(
            `--${refused.join(", --")}: only for a deployment of fastploy.yaml, which names no service.`,
            "usage",
        );
    if (input.positionals.length > 1)
        throw new CliError("Deploy one service at a time, or all without a name.", "usage");
    const minutes = waitMinutes(input, 30);
    const { client, service, environment } = await linkedService(context, input);
    const started = await client.call(v1Contracts.deployApp, {
        params: { appId: service.appId },
        query: {},
    });
    const { deploymentId } = started;
    const data = { service: service.name, deploymentId, status: started.status };
    const logs = `fastploy logs ${service.name} --deployment${environment}`;
    if (flag(input, "no-wait"))
        return {
            data: { ...data, ...startedData(started) },
            text: `Deploying ${service.name}.${waiting(started)} Follow it with ${logs}.`,
        };
    const params = { appId: service.appId, deploymentId };
    const what = `The deployment of ${service.name}`;
    const ended = await follow(context, client, what, params, minutes, logs);
    if (ended.status !== "DEPLOYED") return failed(client, params, ended, what, data);
    return {
        data: { ...data, status: ended.status, commit: ended.gitCommit, image: ended.image },
        text: `Deployed ${service.name}.`,
    };
}
