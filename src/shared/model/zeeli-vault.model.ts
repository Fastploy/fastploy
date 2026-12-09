import * as z from "zod";

/**
 * How connecting Zeeli Vault ended, for an Environment or the whole Organization, passed back to Environment
 * settings or Integrations as `?zeeliVault=`.
 */
export const zeeliVaultConnectMessages = {
    connected: "Zeeli Vault connected.",
    invalid: "This Zeeli Vault connection request is not valid for your account. Start again from Fastploy.",
    forbidden: "Only owners and admins can connect Zeeli Vault.",
    expired: "The connection request expired. Connect Zeeli Vault again.",
    used: "This connection request was already used. Connect Zeeli Vault again if it is not connected.",
    already_connected: "This Environment is already connected to Zeeli Vault. Disconnect it first.",
    link_not_found: "Zeeli Vault no longer has this link. Connect Zeeli Vault again.",
    invalid_token: "Zeeli Vault did not accept Fastploy's identity. Check that it trusts this Fastploy address.",
    unreachable: "Zeeli Vault could not be reached. Connect again in a moment.",
    rate_limited: "Zeeli Vault is limiting requests. Connect again in a minute.",
    failed: "Zeeli Vault could not be connected. Try again.",
} as const;

export type ZeeliVaultConnectOutcome = keyof typeof zeeliVaultConnectMessages;

export function zeeliVaultConnectOutcome(value: string | null | undefined): ZeeliVaultConnectOutcome | undefined {
    return value && Object.hasOwn(zeeliVaultConnectMessages, value) ? (value as ZeeliVaultConnectOutcome) : undefined;
}

export type ZeeliVaultInstallationView = {
    vaultOrganizationName: string;
    createdAt: Date;
    /** The projects it reaches, or every one; unknown while Vault cannot be read. */
    reach?: { selection: "all" | "selected"; projectNames: string[] };
    /** Why Vault could not be read, such as an installation removed in Vault. */
    problem?: string;
};

/** A Vault environment an Environment can link to through the installation. */
export const zeeliVaultChoiceZodModel = z.object({
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
});

export type ZeeliVaultChoice = z.infer<typeof zeeliVaultChoiceZodModel>;

/** What Environment settings and an App's Variables tab show about a link. Names come from Vault; values never leave Vault. */
export const zeeliVaultLinkViewZodModel = z.object({
    vaultOrganizationName: z.string(),
    vaultProjectName: z.string(),
    vaultEnvironmentName: z.string(),
    autoDeploy: z.boolean(),
    latestVersion: z.number().nullable(),
    lastCheckedAt: z.date().nullable(),
    lastError: z.string().nullable(),
    /** Set when Vault no longer knows the link. */
    disconnectedAt: z.date().nullable(),
});

export type ZeeliVaultLinkViewModel = z.infer<typeof zeeliVaultLinkViewZodModel>;

/** Which of the linked Vault environment's keys an App receives. */
export const zeeliVaultSelectionFormZodModel = z
    .object({
        vaultSelection: z.enum(["ALL", "SELECTED", "NONE"]),
        vaultKeys: z.array(z.string().trim().min(1).max(256)).max(1000),
    })
    .refine(({ vaultSelection, vaultKeys }) => vaultSelection !== "SELECTED" || vaultKeys.length > 0, {
        message: "Select at least one key.",
        path: ["vaultKeys"],
    });

export type ZeeliVaultSelectionFormModel = z.infer<typeof zeeliVaultSelectionFormZodModel>;

/** The pending change an App shows when its Zeeli Vault selection or the values it selects changed. */
export const ZEELI_VAULT_PENDING_CHANGE = "Zeeli Vault variables";

/**
 * Whether Deployments of this App read Zeeli Vault when its Environment is linked. Database Apps never do:
 * their variables configure the database itself, and a Vault change should not restart it.
 */
export function receivesZeeliVaultValues(app: { appType: string; vaultSelection: string; vaultKeys: string[] }) {
    if (app.appType !== "APP") return false;
    return app.vaultSelection === "ALL" || (app.vaultSelection === "SELECTED" && app.vaultKeys.length > 0);
}

/** The keys an App receives out of those the Vault environment has, in the Vault environment's order. */
export function selectedZeeliVaultKeys(available: string[], app: { vaultSelection: string; vaultKeys: string[] }) {
    if (app.vaultSelection === "NONE") return [];
    if (app.vaultSelection === "ALL") return available;
    const selected = new Set(app.vaultKeys);
    return available.filter((name) => selected.has(name));
}
