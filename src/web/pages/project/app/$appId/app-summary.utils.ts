import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { shortImageLabel } from "@/web/lib/utils/app-source.utils";

type SummaryApp = Pick<
    AppExtendedModel,
    "appType" | "sourceType" | "containerImageSource" | "domains" | "inboundTraffic"
>;

/** The domain the header links to: the first live one, else the first. */
export function primaryDomain(app: Pick<SummaryApp, "domains">) {
    const appDomain = app.domains.find(({ status }) => status === "ACTIVE") ?? app.domains[0];
    return appDomain
        ? { label: appDomain.hostname, href: `https://${appDomain.hostname}${appDomain.pathPrefix}` }
        : undefined;
}

/** What the running Deployment of a Git App was built from: its commit, the branch it was on, and its page. */
export type RunningCommit = { hash: string; branch?: string; url?: string };

/** `postgres:17` for an image App or a database: without its registry path or digest, a commit hash in its tag shortened. */
export function imageLabel(app: Pick<SummaryApp, "containerImageSource">) {
    return app.containerImageSource ? shortImageLabel(app.containerImageSource) : undefined;
}

/** Inbound traffic rules that keep the Internet from the App's domains. */
function domainsBlocked(app: SummaryApp) {
    return app.domains.length > 0 && app.inboundTraffic !== "ALLOW_ALL" && app.inboundTraffic !== "INTERNET_ONLY";
}

/** The pending changes, and for an App built from source whether deploying them builds it. */
function savedNotDeployed(app: SummaryApp, changes: string[], needsBuild?: boolean) {
    const text = `Saved, not deployed: ${changes.join(", ")}.`;
    if (needsBuild === undefined || app.appType !== "APP" || !isGitSource(app.sourceType)) return text;
    return `${text} ${needsBuild ? "Needs a build." : "Deploys without a build."}`;
}

/** How `projectDeploymentService.getPending` lists a failed last deploy. */
const FAILED_DEPLOY_CHANGE = "Last deploy failed";

export type SummaryAlert = {
    tone: "destructive" | "warning" | "default";
    text: string;
    /** The tab that fixes it, at the settings section that does when given. */
    action?: { label: string; tab: string; section?: string };
};

/** The one thing the header warns about, most urgent first. */
export function summaryAlert({
    app,
    failed,
    vaultLink,
    undeployed,
    needsBuild,
    problem,
}: {
    app: SummaryApp;
    failed: boolean;
    vaultLink: ZeeliVaultLinkViewModel | null;
    undeployed?: string[];
    /** Whether deploying the undeployed changes builds the App; undefined says nothing about it. */
    needsBuild?: boolean;
    /** Why a deploy would stop; its changes can't be listed then. */
    problem?: string;
}): SummaryAlert | undefined {
    // The pending changes carry the last deploy's failure as one more "change".
    const changes = undeployed?.filter((change) => change !== FAILED_DEPLOY_CHANGE) ?? [];
    if (failed || changes.length !== (undeployed?.length ?? 0))
        return { tone: "destructive", text: "Last deploy failed.", action: { label: "View", tab: "deployments" } };
    if (problem) return { tone: "destructive", text: `Can't deploy: ${problem}` };
    if (domainsBlocked(app))
        return {
            tone: "warning",
            text: "Inbound traffic rules block your domains.",
            action: { label: "Fix", tab: "settings", section: "access" },
        };
    if (vaultLink && (vaultLink.lastError || vaultLink.disconnectedAt))
        return { tone: "warning", text: "Zeeli Vault link is broken.", action: { label: "Fix", tab: "variables" } };
    if (changes.length) return { tone: "default", text: savedNotDeployed(app, changes, needsBuild) };
    return undefined;
}

/**
 * The warning as the open tab needs it: no button to the tab already open, and nothing on Variables, which says
 * itself that the Zeeli Vault link is broken.
 */
export function alertForTab(alert: SummaryAlert | undefined, tab: string): SummaryAlert | undefined {
    if (!alert?.action || alert.action.tab !== tab) return alert;
    return tab === "variables" ? undefined : { ...alert, action: undefined };
}
