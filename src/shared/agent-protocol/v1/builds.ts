import * as z from "zod";
import { recordIdZodModel } from "./formats";

/** Names its containers, its log and its workspace. */
const buildIdZodModel = z.string().regex(/^b[0-9a-f]{12}$/);
const imageByDigestZodModel = z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/);
const imageDigestZodModel = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const scriptZodModel = z
    .string()
    .min(1)
    .max(256 * 1024);

/**
 * The Agent clones `git` with `gitImage`, runs `prepare`, when there is one, with `sh -c` in a container that holds no
 * registry credential, then `script` in a fresh rootless BuildKit container that pushes to `registry` (`address:port` on
 * wg0) and writes the digest to its metadata file. `sealed` is not held to sealedZodModel's 64 KiB, since variables can
 * be large. Stopped once it ran `timeoutSeconds`.
 */
export const buildRunZodModel = z.strictObject({
    id: buildIdZodModel,
    app: recordIdZodModel,
    environment: recordIdZodModel,
    git: z.strictObject({
        url: z.string().min(1).max(2048),
        branch: z.string().min(1).max(255).nullable(),
        commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
    }),
    image: imageByDigestZodModel,
    gitImage: imageByDigestZodModel,
    prepare: scriptZodModel.nullable(),
    script: scriptZodModel,
    registry: z.string().regex(/^[A-Za-z0-9.-]+:[0-9]{1,5}$/),
    resources: z.strictObject({
        cpuLimitMillis: z.number().int().min(1).nullable(),
        cpuReservationMillis: z.number().int().min(1).nullable(),
        memoryLimitBytes: z
            .number()
            .int()
            .min(4 * 1024 * 1024)
            .nullable(),
    }),
    timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(4 * 60 * 60),
    sealed: z.string().regex(/^YWdlLWVuY3J5cHRpb24ub3JnL3Yx[A-Za-z0-9+/]*={0,2}$/),
});

/**
 * Build variables, read by BuildKit as secrets; the Git credential, which only the clone sees; and the registry
 * credential for the build's own image and its App's layer caches, which only BuildKit's container holds.
 */
export const buildSecretsZodModel = z.strictObject({
    variables: z.array(
        z.strictObject({
            name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            value: z.string().regex(/^[^\0]*$/),
        }),
    ),
    git: z
        .strictObject({
            username: z.string().nullable(),
            password: z.string().nullable(),
            privateKey: z.string().nullable(),
            knownHosts: z.string().nullable(),
        })
        .nullable(),
    registry: z.strictObject({ host: z.string().min(1).max(255), username: z.string(), password: z.string() }),
});

/** The build's own result then says it was cancelled. */
export const buildCancelZodModel = z.strictObject({ id: buildIdZodModel });

/**
 * Nothing is set on the RUNNING result; the final one carries the digest on success, the step that ended it, its exit
 * code, and whether OOM, its timeout or a cancel ended it.
 */
export const buildRunResultZodModel = z.strictObject({
    digest: imageDigestZodModel.nullable(),
    step: z.enum(["clone", "build"]).nullable(),
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean(),
    timedOut: z.boolean(),
    cancelled: z.boolean(),
});

export type AgentBuildRun = z.infer<typeof buildRunZodModel>;
export type AgentBuildSecrets = z.infer<typeof buildSecretsZodModel>;
