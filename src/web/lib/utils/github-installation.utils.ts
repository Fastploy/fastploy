import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";

/** Where GitHub lets an account choose which repositories Fastploy's GitHub App reaches. */
export function installationSettingsUrl({
    accountType,
    accountLogin,
    installationId,
}: Pick<GitHubInstallationViewModel, "accountType" | "accountLogin" | "installationId">) {
    return accountType === "Organization"
        ? `https://github.com/organizations/${encodeURIComponent(accountLogin)}/settings/installations/${installationId}`
        : `https://github.com/settings/installations/${installationId}`;
}
