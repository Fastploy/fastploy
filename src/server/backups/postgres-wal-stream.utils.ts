import { createHash } from "node:crypto";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import { runnerImage } from "./backup-task.utils";

const MiB = 1024 * 1024;
/** A file of its sealed bundle, in tmpfs. */
const SPEC_PATH = "/run/fastploy/spec.json";
/** The Agent gives this user the spool and the credential. */
const RUNNER_USER = { uid: 65_532, gid: 65_532 };
export const WAL_CREDENTIAL_FILE = "/run/fastploy/storage/credential.json";

export const WAL_STREAM_CLAIM = { cpuMillis: 50, memoryBytes: 64 * MiB };

/** It keeps the database's WAL until it is streamed. */
export const walSlotName = (policyId: string) => `fp_wal_${policyId.replaceAll("-", "")}`;

export const walGenerationPrefix = (walPrefix: string, generation: number) => `${walPrefix}/${generation}`;

/**
 * Written after each upload pass, every 5 seconds. A stream whose credential expired still writes it; it keeps its WAL
 * until a fresh credential arrives.
 */
const healthCheck = (failureThreshold: number, minutes: number) => ({
    http: null,
    tcp: null,
    command: ["sh", "-ec", `find /wal/queue/.health -mmin -${minutes} -print -quit | grep -q .`],
    initialDelaySeconds: 0,
    periodSeconds: 15,
    timeoutSeconds: 3,
    failureThreshold,
    successThreshold: 1,
});

/** The spool and the slot carry a new stream on. */
export function walStreamSpec(): RuntimeSpec {
    return {
        image: runnerImage(),
        command: null,
        args: ["--spec", SPEC_PATH],
        workingDir: null,
        user: RUNNER_USER,
        resources: {
            cpuLimitMillis: 1000,
            cpuReservationMillis: WAL_STREAM_CLAIM.cpuMillis,
            memoryLimitBytes: 512 * MiB,
            pidsLimit: 64,
        },
        stopSignal: "SIGTERM",
        gracePeriodSeconds: 30,
        // The first pass may wait for the database to leave recovery after a restore.
        startup: healthCheck(240, 2),
        readiness: healthCheck(4, 2),
        volumes: [],
        preStop: null,
        imageMounts: null,
    };
}

export function walStreamBundle(spec: unknown): SealedBundle {
    return {
        variables: [],
        files: [{ path: SPEC_PATH, mode: 0o400, content: Buffer.from(JSON.stringify(spec)).toString("base64") }],
        registry: null,
    };
}

export function walStreamConfigHash(runtime: RuntimeSpec, spec: unknown) {
    return createHash("sha256").update(JSON.stringify({ runtime, spec })).digest("hex");
}
