/**
 * The control plane's side of the tasks drill (tools/drills/dr-tasks.sh), run against the same database as
 * the real control plane the drill starts, whose worker and gateway deliver the tasks to the Server:
 *
 *   tsx tools/drills/dr-tasks-control-plane.ts app COMPUTE IMAGE           an image App with one Replica; prints its ID
 *   tsx tools/drills/dr-tasks-control-plane.ts deploy APP [PRE_DEPLOY]     sets the App's pre-deploy command (none when
 *       empty), deploys it and waits; prints one JSON line: the Deployment's status and error, its pre-deploy task
 *       and the step's lines of the deploy log
 *   tsx tools/drills/dr-tasks-control-plane.ts run APP COMMAND             runs a command and waits; prints one JSON
 *       line: the run, whether its address was a TASK member of the Compute's net.config while it ran, and its output
 *
 * It needs the control plane's environment (DATABASE_URL, FP_ENCRYPTION_KEY, FP_PLATFORM_DOMAIN).
 */

import { setTimeout as delay } from "node:timers/promises";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import appJobService from "@/server/jobs/app-job.service";
import runOutputService from "@/server/jobs/run-output.service";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";

const TIMEOUT_MS = 10 * 60_000;
const client = () => dataAccess.client;

async function app(computeId: string, image: string) {
    const target = await client().compute.findUniqueOrThrow({ where: { id: computeId } });
    const project = await client().project.create({
        data: { name: "Tasks drill", organizationId: target.organizationId },
    });
    const environment = await client().environment.create({
        data: {
            id: crypto.randomUUID(),
            organizationId: target.organizationId,
            projectId: project.id,
            computeId,
            name: "Production",
            slug: "production",
        },
    });
    const saved = await appService.save({
        name: "web",
        projectId: project.id,
        environmentId: environment.id,
        sourceType: "CONTAINER",
        containerImageSource: image,
        replicas: 1,
    });
    console.log(saved.id);
}

/** A Deployment still on its way. */
const ACTIVE = ["PENDING", "BUILDING", "DEPLOYING"];

/** Reads a row every half second until `ended` holds for it; it did not end once `started` is 10 minutes ago. */
async function untilEnded<T extends { id: string }>(
    kind: string,
    started: number,
    read: () => Promise<T>,
    ended: (row: T) => boolean,
): Promise<T> {
    for (;;) {
        const row = await read();
        if (ended(row)) return row;
        if (Date.now() - started > TIMEOUT_MS) throw new Error(`${kind} ${row.id} did not end in 10 minutes.`);
        await delay(500);
    }
}

async function latestDeployment(appId: string) {
    const [deployment] = await client().appDeployment.findMany({
        where: { appId },
        orderBy: { createdAt: "desc" },
        take: 1,
    });
    if (!deployment) throw new Error("The deploy made no Deployment.");
    return deployment;
}

async function deploy(appId: string, preDeploy: string) {
    await appService.save({ id: appId, preDeployCommand: preDeploy || null });
    const started = Date.now();
    const error = await appService.buildAndDeploy(appId).then(
        () => null,
        (failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
    );
    const deployment = await untilEnded(
        "Deployment",
        started,
        () => latestDeployment(appId),
        ({ status }) => !ACTIVE.includes(status),
    );
    const task = await client().task.findUnique({ where: { source: `pre-deploy-${deployment.id}` } });
    console.log(
        JSON.stringify({
            deployment: deployment.id,
            status: deployment.status,
            failedStage: deployment.failedStage,
            error: deployment.errorMessage ?? error,
            seconds: Math.round((Date.now() - started) / 100) / 10,
            task: task && { id: task.id, state: task.state, exitCode: task.exitCode, error: task.error },
        }),
    );
}

/** Whether the latest net.config of the App's Compute lists the address as a TASK member. */
async function isMember(address: string) {
    const [document] = await client().agentWork.findMany({
        where: { kind: "net.config" },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { payload: true },
    });
    if (!document) return false;
    const { members } = netConfigZodModel.parse(document.payload).isolation;
    return members.some((member) => member.address === address && member.role === "TASK");
}

async function run(appId: string, command: string) {
    const started = Date.now();
    const runId = await appJobService.runCommand(appId, command, 5);
    let member = false;
    const row = await untilEnded(
        "Run",
        started,
        async () => {
            const row = await client().appJobRun.findUniqueOrThrow({ where: { id: runId }, include: { task: true } });
            const address = row.task?.address;
            if (address && !member) member = await isMember(address);
            return row;
        },
        ({ status }) => status !== "RUNNING",
    );
    const output = await runOutputService.logs(appId, runId);
    console.log(
        JSON.stringify({
            run: runId,
            status: row.status,
            exitCode: row.exitCode,
            failure: row.failure,
            taskMemberWhileRunning: member,
            seconds: Math.round((Date.now() - started) / 100) / 10,
            output,
        }),
    );
}

const commands: Record<string, (...args: string[]) => Promise<void>> = {
    app: (id, image) => app(id ?? "", image ?? ""),
    deploy: (id, preDeploy) => deploy(id ?? "", preDeploy ?? ""),
    run: (id, command) => run(id ?? "", command ?? ""),
};

const [command = "", ...args] = process.argv.slice(2);
const done =
    commands[command]?.(...args) ?? Promise.reject(new Error("Usage: see the top of dr-tasks-control-plane.ts"));
done.then(
    () => dataAccess.client.$disconnect(),
    async (error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        await dataAccess.client.$disconnect();
    },
);
