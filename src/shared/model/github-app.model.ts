export type GitHubInstallationViewModel = {
    id: string;
    installationId: string;
    accountLogin: string;
    accountType: string;
    repositorySelection: string;
    suspendedAt: Date | null;
    removedAt: Date | null;
};

export type GitHubRepositoryViewModel = {
    id: string;
    name: string;
    fullName: string;
    private: boolean;
    defaultBranch: string;
    owner: string;
};

/** What Integrations says after GitHub sent someone back from installing the Fastploy GitHub App. */
export const githubConnectMessages = {
    connected: "GitHub connected.",
    requested: "An owner of that GitHub organization must approve Fastploy first. Then add it again.",
    invalid: "GitHub didn't send an installation back. Try again.",
    expired: "The request expired or was already used. Try again.",
    "not-yours":
        "Only someone who administers every repository it shares, such as an owner of that GitHub organization, or the person whose GitHub account it is, can connect it. Ask them to add it here.",
    "other-organization": "That GitHub account is connected to another Fastploy Organization. Remove it there first.",
    forbidden: "Only owners and admins can connect GitHub.",
    failed: "Couldn't connect GitHub. Try again.",
} as const;

export type GitHubConnectOutcome = keyof typeof githubConnectMessages;

export function githubConnectOutcome(value: string | null | undefined): GitHubConnectOutcome | undefined {
    return value && Object.hasOwn(githubConnectMessages, value) ? (value as GitHubConnectOutcome) : undefined;
}

export type GitHubInstallationHealthModel = GitHubInstallationViewModel & {
    connectionStatus: "checking" | "connected" | "suspended" | "removed" | "unverified";
    managementUrl?: string;
};
