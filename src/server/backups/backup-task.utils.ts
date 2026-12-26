import type { Task } from "@prisma/client";
import type * as z from "zod";
import type { AgentTaskRun } from "@/shared/agent-protocol/v1/runtime";
import { backupRunFailureModel, backupRunResultModel } from "@/shared/model/backup-run-result.model";
import type { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";

/** A file of its task's sealed bundle, in tmpfs. */
const RUNNER_SPEC_PATH = "/run/fastploy/spec.json";
export const RUNNER_TIMEOUT_SECONDS = 86_400;
/** After a run's task should have ended by its timeout, how long its Server gets to say so; then the run fails. */
export const RUNNER_DEADLINE_GRACE_MS = 15 * 60_000;
/**
 * A run's credential to its storage ends with the run's deadline: it lets the longest run finish, and cannot overwrite
 * what the run wrote for long after.
 */
export const RUNNER_STORAGE_TTL_SECONDS = RUNNER_TIMEOUT_SECONDS + RUNNER_DEADLINE_GRACE_MS / 1_000;
/** backup-runner/Dockerfile's user, which owns its spec. */
const RUNNER_USER = { uid: 65_532, gid: 65_532 };
const GIB = 1024 ** 3;

export type RunnerResult = z.output<typeof backupRunResultModel>;
type RunnerSpec = z.output<typeof backupRunSpecModel>;

export const backupTaskSource = (runId: string, attempt: number) => `backup-${runId}-${attempt}`;
export const verificationTaskSource = (verificationId: string, attempt: number) =>
    attempt === 1 ? `verify-${verificationId}` : `verify-${verificationId}-${attempt}`;
export const restoreTaskSource = (restoreId: string, attempt = 1) =>
    attempt === 1 ? `restore-${restoreId}` : `restore-${restoreId}-${attempt}`;
export const isBackupTask = (source: string) => /^(backup|verify|restore)-/.test(source);
/**
 * The backup runner reaches its storage on the internet and its database; any other task reaches what its App reaches.
 */
export const taskRole = (source: string): "BACKUP" | "TASK" => (isBackupTask(source) ? "BACKUP" : "TASK");

export function runnerImage(): string {
    const image = process.env.FP_BACKUP_RUNNER_IMAGE;
    if (!image || !/@sha256:[a-f0-9]{64}$/.test(image))
        throw new ServiceException("Backups are unavailable right now.");
    return image;
}

/** It reads and writes every file of the Volume as its owner left it. */
const ROOT_USER = { uid: 0, gid: 0 };

/** Root to keep every file's owner, where it reads a snapshot or writes a Volume; not to watch one fill up. */
export function runnerContainer(spec: RunnerSpec, volumes: AgentTaskRun["spec"]["volumes"] = []) {
    const runtime: Omit<AgentTaskRun["spec"], "sealed"> = {
        image: runnerImage(),
        command: null,
        args: ["--spec", RUNNER_SPEC_PATH],
        workingDir: null,
        user: volumes.some(({ readOnly, snapshot }) => !readOnly || snapshot) ? ROOT_USER : RUNNER_USER,
        resources: { cpuLimitMillis: 2000, cpuReservationMillis: 100, memoryLimitBytes: 2 * GIB, pidsLimit: null },
        stopSignal: null,
        gracePeriodSeconds: 30,
        startup: null,
        readiness: null,
        volumes,
        preStop: null,
        imageMounts: null,
        certificate: null,
    };
    const content = Buffer.from(JSON.stringify(spec)).toString("base64");
    return {
        spec: runtime,
        bundle: { variables: [], files: [{ path: RUNNER_SPEC_PATH, mode: 0o400, content }], registry: null },
    };
}

export type RunnerOutcome =
    | { completed: true; result: RunnerResult }
    | {
          completed: false;
          errorCode: string;
          detail: string;
          /** How much larger the database's Volume has to be for its restore to run again. */
          shortBytes?: number;
      };

const json = (line: string): unknown => {
    try {
        return JSON.parse(line);
    } catch {
        return undefined;
    }
};

/** The runner prints its result as its last line, or a failure line with its error code. */
export function runnerOutcome(
    task: Pick<Task, "state" | "output" | "error" | "cancelled" | "timedOut" | "lost">,
): RunnerOutcome {
    const output = task.output ?? "";
    if (task.state === "SUCCEEDED") {
        const result = lastLineOf(output, backupRunResultModel);
        if (result) return { completed: true, result };
        return { completed: false, errorCode: "RUNNER_RESULT_UNREADABLE", detail: output };
    }
    if (task.cancelled) return { completed: false, errorCode: "CANCELLED_BY_USER", detail: "" };
    if (task.timedOut) return { completed: false, errorCode: "RUNNER_DEADLINE_EXCEEDED", detail: "" };
    const failure = lastLineOf(output, backupRunFailureModel);
    if (failure)
        return { completed: false, errorCode: failure.errorCode, detail: output, shortBytes: failure.shortBytes };
    const error = task.error ?? "";
    if (task.lost) return { completed: false, errorCode: "RUNNER_INTERRUPTED", detail: `${error}\n${output}` };
    if (/^The image .+ could not be pulled/.test(error))
        return { completed: false, errorCode: "RUNNER_IMAGE_UNAVAILABLE", detail: error };
    return { completed: false, errorCode: "RUNNER_FAILED", detail: `${error}\n${output}` };
}

/**
 * Whether a restore's task that ended without a restored database emptied it, or may have: a killed runner says nothing,
 * and its Server may have reported only its end.
 */
export function databaseEmptiedBy(task: Pick<Task, "output" | "startedAt" | "exitCode" | "lost">): boolean {
    const failure = lastLineOf(task.output ?? "", backupRunFailureModel);
    return failure ? failure.databaseEmptied : Boolean(task.startedAt) || task.exitCode !== null || task.lost;
}

function lastLineOf<T>(output: string, model: z.ZodType<T>): T | undefined {
    for (const line of output.trim().split("\n").reverse()) {
        const parsed = model.safeParse(json(line));
        if (parsed.success) return parsed.data;
    }
    return undefined;
}

/** No retry of the database fixes it. */
export const BACKUP_UNREADABLE =
    "Fastploy couldn't read this Backup: its files in storage are missing or damaged, or its Storage Connection can't reach them.";

const runnerImageUnavailable = (image: string) =>
    `The Server could not download the backup tool (${image}). Check that the image exists and the Server can reach its registry.`;

export function unstartableRunnerReason(outcome: RunnerOutcome): string | undefined {
    if (outcome.completed || outcome.errorCode !== "RUNNER_IMAGE_UNAVAILABLE") return undefined;
    return runnerImageUnavailable(/^The image (\S+)/.exec(outcome.detail)?.[1] ?? "the backup tool");
}
