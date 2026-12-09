import * as z from "zod";
import { timestampZodModel } from "./formats";

/**
 * The report of agent/internal/hostsecurity, schema 1, defined on its own in
 * agent/internal/proto/v1/security_report.go. Read strictly: every field is required, `firewall.blockedDrops` too (`{}`
 * when nothing was dropped), and times stay strings.
 */
const text = z.string().max(256);
const texts = z.array(text).max(500);
const port = z.number().int().min(0).max(65535);
const count = z.number().int().min(0);
const sshSetting = z.string().max(64);

const signInMethods = ["SSH_KEY", "SSH_PASSWORD", "SSH_OTHER", "TAILSCALE_SSH", "CONSOLE", "REMOTE"] as const;

const systemFields = {
    os: z.strictObject({ id: text, versionId: text, prettyName: text, codename: text }),
    kernel: z.strictObject({ running: text, newestInstalled: text, installed: texts }),
    bootId: text,
    uptimeSeconds: count,
    updates: z.strictObject({
        securityCount: count,
        otherCount: count,
        securityPackages: texts,
        otherPackages: texts,
        listsRefreshedAt: timestampZodModel.nullable(),
    }),
    automaticUpdates: z.strictObject({
        installed: z.boolean(),
        enabled: z.boolean(),
        lastRunAt: timestampZodModel.nullable(),
    }),
    restartRequired: z.strictObject({
        required: z.boolean(),
        since: timestampZodModel.nullable(),
        packages: texts,
    }),
};

const accessFields = {
    ssh: z.strictObject({
        installed: z.boolean(),
        active: z.boolean(),
        passwordAuthentication: sshSetting,
        kbdInteractiveAuthentication: sshSetting,
        permitRootLogin: sshSetting,
        permitEmptyPasswords: sshSetting,
        pubkeyAuthentication: sshSetting,
        ports: z.array(port).max(64),
    }),
    accounts: z.strictObject({
        extraRootAccounts: texts,
        emptyPasswordAccounts: texts,
        passwordAccounts: texts,
        keyAccounts: z.array(z.strictObject({ name: text, keys: count })).max(500),
        administrators: texts,
    }),
    signIns: z.strictObject({
        entries: z
            .array(
                z.strictObject({
                    at: timestampZodModel,
                    account: text,
                    source: text,
                    method: z.enum(signInMethods),
                    keyFingerprint: text,
                    identity: text,
                    line: text,
                }),
            )
            .max(100),
        wtmp: z.boolean(),
        journal: z.boolean(),
        journalPersistent: z.boolean(),
    }),
    sshKeys: z.strictObject({
        keys: z
            .array(
                z.strictObject({
                    account: text,
                    type: text,
                    fingerprint: text,
                    comment: text,
                    from: text,
                    command: text,
                    options: text,
                    file: z.string().max(4096),
                }),
            )
            .max(1000),
        malformedLines: count,
        truncated: z.boolean(),
    }),
};

const networkFields = {
    listening: z
        .array(
            z.strictObject({
                protocol: z.enum(["tcp", "udp"]),
                address: z.string().max(64),
                port,
                processes: texts,
                scope: z.enum(["public", "private", "local"]),
            }),
        )
        .max(2000),
    firewall: z.strictObject({
        nftablesTables: texts,
        ufwActive: z.boolean(),
        /** In the Agent's one table, `inet fastploy`. */
        filtering: z.boolean(),
        blockedDrops: z.record(z.string().max(16), count),
    }),
};

export const agentSecurityReportZodModel = z.strictObject({
    schemaVersion: z.literal(1),
    collectedAt: timestampZodModel,
    ...systemFields,
    ...accessFields,
    ...networkFields,
    sysctl: z.record(text, z.string().max(256)),
    fileModes: z.record(text, z.string().regex(/^[0-7]{4}$/)),
    timeSynchronized: z.boolean().nullable(),
    rootDiskUsedPercent: z.number().int().min(0).max(100).nullable(),
    failedUnits: texts,
    errors: z.array(z.string().max(1000)).max(50),
});
