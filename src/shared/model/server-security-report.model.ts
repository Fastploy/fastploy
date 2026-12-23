import * as z from "zod";

/** The report schema this control plane reads; see agent/internal/hostsecurity/report.go. */
const SERVER_SECURITY_REPORT_SCHEMA = 1;

const name = z.string().max(256);
const names = z.array(name).max(500);
const timestamp = z.coerce.date();
const sshSetting = z.string().max(64);

const listenerZodModel = z.object({
    protocol: z.enum(["tcp", "udp"]),
    address: z.string().max(64),
    port: z.number().int().min(0).max(65535),
    processes: names,
    scope: z.enum(["public", "private", "local"]),
});

const signInMethodZodModel = z.enum(["SSH_KEY", "SSH_PASSWORD", "SSH_OTHER", "TAILSCALE_SSH", "CONSOLE", "REMOTE"]);

export const signInZodModel = z.object({
    at: timestamp,
    account: name,
    source: name,
    method: signInMethodZodModel,
    keyFingerprint: name,
    identity: name,
    line: name,
});

const sshKeyZodModel = z.object({
    account: name,
    type: name,
    fingerprint: name,
    comment: name,
    from: name,
    command: name,
    options: name,
    file: z.string().max(4096),
});

/** Sign-ins and SSH keys come from Server Agent 0.5.0; an older Agent's report has neither. */
const accessFields = {
    signIns: z
        .object({
            entries: z.array(signInZodModel).max(100),
            wtmp: z.boolean(),
            journal: z.boolean(),
            journalPersistent: z.boolean(),
        })
        .optional(),
    sshKeys: z
        .object({
            keys: z.array(sshKeyZodModel).max(1000),
            malformedLines: z.number().int().min(0),
            truncated: z.boolean(),
        })
        .optional(),
};

export const serverSecurityReportZodModel = z.object({
    ...accessFields,
    schemaVersion: z.literal(SERVER_SECURITY_REPORT_SCHEMA),
    collectedAt: timestamp,
    os: z.object({ id: name, versionId: name, prettyName: name, codename: name }),
    kernel: z.object({ running: name, newestInstalled: name, installed: names.optional() }),
    bootId: name,
    uptimeSeconds: z.number().int().min(0),
    updates: z.object({
        securityCount: z.number().int().min(0),
        otherCount: z.number().int().min(0),
        securityPackages: names,
        otherPackages: names,
        listsRefreshedAt: timestamp.nullable(),
    }),
    automaticUpdates: z.object({ installed: z.boolean(), enabled: z.boolean(), lastRunAt: timestamp.nullable() }),
    restartRequired: z.object({ required: z.boolean(), since: timestamp.nullable(), packages: names }),
    ssh: z.object({
        installed: z.boolean(),
        active: z.boolean(),
        passwordAuthentication: sshSetting,
        kbdInteractiveAuthentication: sshSetting,
        permitRootLogin: sshSetting,
        permitEmptyPasswords: sshSetting,
        pubkeyAuthentication: sshSetting,
        ports: z.array(z.number().int().min(0).max(65535)).max(64),
    }),
    accounts: z.object({
        extraRootAccounts: names,
        emptyPasswordAccounts: names,
        passwordAccounts: names,
        keyAccounts: z.array(z.object({ name, keys: z.number().int().min(0) })).max(500),
        administrators: names,
    }),
    listening: z.array(listenerZodModel).max(2000),
    firewall: z.object({
        nftablesTables: names,
        ufwActive: z.boolean(),
        /** The lockdown's chain is loaded. A stored report that does not say so reads as without it. */
        filtering: z.boolean().default(false),
        /** Packets of blocked visitors since the last report, by country code or "addresses" (Agent 0.6.0). */
        blockedDrops: z.record(z.string().max(16), z.number().int().min(0)).optional(),
    }),
    sysctl: z.record(name, z.string().max(256)),
    fileModes: z.record(name, z.string().regex(/^[0-7]{4}$/)),
    timeSynchronized: z.boolean().nullable(),
    rootDiskUsedPercent: z.number().int().min(0).max(100).nullable(),
    failedUnits: names,
    errors: z.array(z.string().max(1000)).max(50),
});

export type ServerSecurityReport = z.infer<typeof serverSecurityReportZodModel>;
export type ServerSignIn = z.infer<typeof signInZodModel>;
export type ServerSshKey = z.infer<typeof sshKeyZodModel>;
export type SignInMethod = z.infer<typeof signInMethodZodModel>;
