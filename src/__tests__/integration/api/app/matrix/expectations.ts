import type { Contract } from "@/shared/api/contract";

/** How a request ended: it passed authorization ("pass"), or the pipeline or handler refused it. */
export type Outcome = "pass" | 401 | 403 | 404;

type KeyRole = "READ" | "DEPLOY" | "FULL";
const RANK: Record<KeyRole, number> = { READ: 0, DEPLOY: 1, FULL: 2 };

/** What a person may do with the fixture's App A, in Project A and Environment A, by role and group. */
type Caps = {
    admin: boolean;
    owner: boolean;
    readApp: boolean;
    writeApp: boolean;
    /** Read access to Project A: some of its Apps, or all of them. */
    readProject: boolean;
    /** All of Project A, as Environments and Stacks need. */
    wholeProject: boolean;
    createApps: boolean;
    deleteApps: boolean;
    backups: boolean;
    /** A REST API key's limits, for the key personas; none for a person's own unlimited key. */
    key?: { role: KeyRole; otherProject?: boolean; otherEnvironment?: boolean };
};

const NONE: Caps = {
    admin: false,
    owner: false,
    readApp: false,
    writeApp: false,
    readProject: false,
    wholeProject: false,
    createApps: false,
    deleteApps: false,
    backups: false,
};
const ALL: Caps = {
    admin: true,
    owner: false,
    readApp: true,
    writeApp: true,
    readProject: true,
    wholeProject: true,
    createApps: true,
    deleteApps: true,
    backups: true,
};
const MEMBER: Caps = { ...NONE, readApp: true, writeApp: true, readProject: true, wholeProject: true };

/** Who calls. `session` false: only an API key; `banned`: suspended; `member` false: no ACTIVE membership in A. */
export type Persona = {
    caps: Caps;
    platformRole?: "platform_owner" | "platform_operator" | "platform_support" | "platform_auditor";
    banned?: boolean;
    twoFactor?: boolean;
    keyOnly?: boolean;
    outside?: boolean;
};

const owner: Caps = { ...ALL, owner: true };

export const PERSONAS = {
    owner: { caps: owner },
    admin: { caps: ALL },
    member: { caps: MEMBER },
    noGroup: { caps: NONE },
    projectReader: { caps: { ...NONE, readApp: true, readProject: true, wholeProject: true } },
    otherProjectReader: { caps: NONE },
    oneAppReader: { caps: { ...NONE, readApp: true, readProject: true } },
    backupsGroup: { caps: { ...MEMBER, backups: true } },
    /** Sees App A's Backups, and changes nothing about the App. */
    backupsReader: { caps: { ...NONE, readApp: true, readProject: true, wholeProject: true, backups: true } },
    /** A group that creates and deletes Project A's Apps, without being an admin. */
    appManager: { caps: { ...MEMBER, createApps: true, deleteApps: true } },
    platformOwner: { caps: MEMBER, platformRole: "platform_owner" },
    platformOperator: { caps: MEMBER, platformRole: "platform_operator" },
    platformSupport: { caps: MEMBER, platformRole: "platform_support" },
    platformAuditor: { caps: MEMBER, platformRole: "platform_auditor" },
    suspendedOperator: { caps: MEMBER, platformRole: "platform_operator", banned: true },
    operatorWithoutTwoFactor: { caps: MEMBER, platformRole: "platform_operator", twoFactor: false },
    outsideOperator: { caps: NONE, platformRole: "platform_operator", outside: true },
    readKey: { caps: { ...owner, key: { role: "READ" } }, keyOnly: true },
    deployKey: { caps: { ...owner, key: { role: "DEPLOY" } }, keyOnly: true },
    otherProjectKey: { caps: { ...owner, key: { role: "FULL", otherProject: true } }, keyOnly: true },
    otherEnvironmentKey: { caps: { ...owner, key: { role: "FULL", otherEnvironment: true } }, keyOnly: true },
} satisfies Record<string, Persona>;
export type Who = keyof typeof PERSONAS;

/** Whether a key, if any, reaches the target: `environment` says the target is in Environment A. */
function keyHides(caps: Caps, environment: boolean) {
    const key = caps.key;
    return !!key && (!!key.otherProject || (environment && !!key.otherEnvironment));
}

function keyReaches(caps: Caps, role: KeyRole, environment: boolean) {
    return !keyHides(caps, environment) && RANK[caps.key?.role ?? "FULL"] >= RANK[role];
}

const unlimited = (caps: Caps) =>
    !caps.key || (caps.key.role === "FULL" && !caps.key.otherProject && !caps.key.otherEnvironment);
const passIf = (allowed: boolean): Outcome => (allowed ? "pass" : 403);
const KEY_ROLE: Record<string, KeyRole> = { read: "READ", deploy: "DEPLOY" };

type Rule = { reads: (c: Caps) => boolean; allows: (c: Caps, level: string) => boolean; environment: boolean };

const APP: Rule = {
    reads: (c) => c.readApp,
    allows: (c, level) => (level === "read" ? c.readApp : level === "delete" ? c.deleteApps : c.writeApp),
    environment: true,
};
const STACK: Rule = {
    reads: (c) => c.wholeProject,
    // Deleting a Stack deletes its Apps, so it also takes the access that deletes them.
    allows: (c, level) => (level === "read" ? c.wholeProject : c.createApps && (level !== "delete" || c.deleteApps)),
    environment: true,
};

/** A Backup, its schedule, run or restore of App A: access to Backups, then the App at the level. */
const BACKUP: Rule = { reads: (c) => c.backups && c.readApp, allows: APP.allows, environment: true };

/** A Project: reading it, creating or deleting its Apps by the group's rights, deleting it as an admin. */
const PROJECT_LEVELS: Record<string, (c: Caps) => boolean> = {
    read: (c) => c.readProject,
    createApp: (c) => c.createApps,
    deleteApp: (c) => c.deleteApps,
};
/** The Organization's settings: owners and admins only, and no one else is told they exist. */
const ADMIN_SETTING: Rule = { reads: (c) => c.admin, allows: (c) => c.admin, environment: false };
const RULES: Record<string, Rule> = {
    app: APP,
    deployment: APP,
    run: APP,
    cronJob: APP,
    appPort: APP,
    appPublicPort: APP,
    basicAuth: APP,
    build: APP,
    volume: APP,
    restorePoint: APP,
    returnedVolume: APP,
    project: {
        reads: (c) => c.readProject,
        allows: (c, level) => PROJECT_LEVELS[level]?.(c) ?? c.admin,
        environment: false,
    },
    environment: {
        reads: (c) => c.wholeProject,
        allows: (c, l) => (l === "read" ? c.wholeProject : c.admin),
        environment: true,
    },
    stack: STACK,
    stackDeployment: STACK,
    plan: STACK,
    // The fixture's request asks for an App's variables: setting them takes write access to the App.
    variableRequest: {
        reads: (c) => c.readApp,
        allows: (c, level) => (level === "read" ? c.readApp : c.writeApp),
        environment: true,
    },
    compute: { reads: (c) => c.admin, allows: (c) => c.admin, environment: false },
    /** The fixture's key is the owner's: anyone else's own key is another one, so theirs is not found. */
    restApiKey: { reads: (c) => c.owner, allows: () => true, environment: false },
    ...Object.fromEntries(
        [
            "notificationWebhook",
            "gitConnection",
            "registryConnection",
            "storageConnection",
            "member",
            "userGroup",
            "invitation",
        ].map((kind) => [kind, ADMIN_SETTING]),
    ),
    domain: { reads: (c) => c.admin, allows: (c) => c.admin, environment: false },
    appDomain: APP,
    recoveryPoint: BACKUP,
    restoreRun: BACKUP,
    backupRun: BACKUP,
    backupVerification: BACKUP,
    backupPolicy: BACKUP,
};

/** The Organization's own resources, outside any Project: a limited key is refused them (403), not kept from them. */
const ORGANIZATION_WIDE = new Set(["compute", "domain"]);

export function resource(caps: Caps, kind: string, level: string): Outcome {
    const rule = RULES[kind];
    if (!rule) throw new Error(`The matrix knows no rule for ${kind}.`);
    // Someone who may not see it, or a key limited to other Projects or Environments, is told nothing.
    // A Compute belongs to no Project: a limited key is refused it (403), not kept from seeing it.
    if (!rule.reads(caps) || (!ORGANIZATION_WIDE.has(kind) && keyHides(caps, rule.environment))) return 404;
    if (!rule.allows(caps, level)) return 403;
    // Deleting a Project needs a key without limits, like the Organization's settings.
    if (kind === "project" && level === "delete") return passIf(unlimited(caps));
    if (ORGANIZATION_WIDE.has(kind)) return passIf(unlimited(caps));
    return passIf(keyReaches(caps, KEY_ROLE[level] ?? "FULL", rule.environment));
}

/** Backups: access to Backups, then the App at the level, as the v1 backup handlers ask. */
function backups(caps: Caps, level: "read" | "deploy" | "write"): Outcome {
    if (!caps.backups) return 403;
    return resource(caps, "app", level);
}

/** The stack rule's write, which linking a Stack and opening a pull request take. */
const stackWrite = (c: Caps) => resource(c, "stack", "write");

/** How a handler that authorizes itself decides, as its code says, by what the caller may do. */
export type Decide = (caps: Caps) => Outcome;

/** What each v1 and raw handler that authorizes itself decides; an `/api/app` area says it in its fixtures file. */
const IN_HANDLER: Record<string, Decide> = {
    // A Deployment no one has: refused with 400 once the requester is known.
    streamBuildLogs: () => "pass",
    // A Replica no one has: 404 for everyone.
    streamReplicaLogs: () => 404,
    // A Deployment of App A, named without its App.
    getDeployment: (c) => resource(c, "app", "read"),
    listEnvironments: (c) => resource(c, "project", "read"),
    // Named with Project A, which only those who create its Apps may browse repositories for.
    listGitHubRepositories: (c) => passIf(c.createApps),
    listGitHubBranches: (c) => passIf(c.createApps),
    createEnvironment: (c) => passIf(c.admin && keyReaches(c, "FULL", false)),
    setEnvironmentVariables: (c) => {
        const read = resource(c, "environment", "read");
        return read !== "pass" ? read : passIf(c.admin && keyReaches(c, "DEPLOY", true));
    },
    createDatabase: (c) => {
        const read = resource(c, "environment", "read");
        return read !== "pass" ? read : passIf(c.createApps && keyReaches(c, "FULL", true));
    },
    linkZeeliVault: (c) => {
        if (!c.admin) return 403;
        const read = resource(c, "environment", "read");
        return read !== "pass" ? read : passIf(keyReaches(c, "FULL", true));
    },
    saveApp: (c) => passIf(c.writeApp && keyReaches(c, "FULL", true)),
    "saveApp:create": (c) => passIf(c.createApps && keyReaches(c, "FULL", true)),
    createVariableRequest: (c) => passIf(c.writeApp && keyReaches(c, "DEPLOY", true)),
    getRepository: (c) => passIf(c.admin && (c.key?.role ?? "FULL") === "FULL"),
    linkStack: stackWrite,
    exportEnvironmentPullRequest: stackWrite,
    listBackups: (c) => backups(c, "read"),
    startBackup: (c) => backups(c, "deploy"),
    getBackup: (c) => backups(c, "read"),
    restoreBackup: (c) => backups(c, "write"),
    restoreBackupIntoNewDatabase: (c) => {
        const restores = backups(c, "write");
        return restores !== "pass" ? restores : passIf(c.createApps && keyReaches(c, "FULL", true));
    },
    getServerLoss: (c) => backups(c, "read"),
    restoreOnAnotherServer: (c) => backups(c, "write"),
    getRestore: (c) => backups(c, "read"),
};

const OPERATOR_PERMISSION = {
    reader: () => true,
    manager: (role: string) => role === "platform_owner" || role === "platform_operator",
    owner: (role: string) => role === "platform_owner",
};

function platform(persona: Persona, level: "reader" | "manager" | "owner"): Outcome {
    if (!persona.platformRole) return 403;
    if (!OPERATOR_PERMISSION[level](persona.platformRole)) return 403;
    return level !== "reader" && persona.twoFactor === false ? 403 : "pass";
}

function decisionOf(name: string, inHandler: Record<string, Decide>): Decide {
    const decide = inHandler[name] ?? IN_HANDLER[name];
    if (!decide) throw new Error(`The matrix does not know how ${name} authorizes.`);
    return decide;
}

/**
 * What a contract's `access`, and for `inHandler` its handler, gives a persona calling with its own credentials;
 * `inHandler` holds the decisions of the surface's areas.
 */
export function expected(
    persona: Persona,
    contract: Contract,
    name: string,
    inHandler: Record<string, Decide> = {},
): Outcome {
    const { access } = contract;
    // Anyone may call a public route; nobody is asked who they are.
    if (access.kind === "public") return "pass";
    if (persona.banned) return 401;
    // A key never opens the dashboard's API or its streams, and no one is anyone in an Organization they are not a
    // member of.
    if (contract.surface !== "v1" && persona.keyOnly) return 401;
    if (access.kind === "platform") return platform(persona, access.level);
    const anyone = access.kind === "signedIn" && access.withoutOrganization;
    if (persona.outside) return anyone ? "pass" : 401;
    const caps = persona.caps;
    switch (access.kind) {
        case "signedIn":
            return "pass";
        case "organization":
            return passIf((access.role === "owner" ? caps.owner : caps.admin) && unlimited(caps));
        case "backups":
            return passIf(caps.backups);
        case "resource":
            return resource(caps, access.resource, access.level);
        case "inHandler":
            return decisionOf(name, inHandler)(caps);
    }
}
