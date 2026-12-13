import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { shortImageLabel } from "@/web/lib/utils/app-source.utils";

type SummaryApp = Pick<
    AppExtendedModel,
    | "appType"
    | "sourceType"
    | "gitBranch"
    | "containerImageSource"
    | "cpuReservation"
    | "cpuLimit"
    | "memoryReservation"
    | "memoryLimit"
    | "domains"
    | "inboundTraffic"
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

/**
 * `main@a1b2c3d` for an App built from Git: the branch and short commit of the running Deployment, whose branch the
 * settings may have changed since, else the branch it will build; `postgres:17` for an image, without its registry
 * path or digest and with a commit hash in its tag shortened.
 */
export function sourceLabel(app: SummaryApp, runningCommit?: RunningCommit) {
    if (app.appType === "APP" && app.sourceType !== "CONTAINER") {
        const branch = runningCommit ? runningCommit.branch : app.gitBranch;
        return [branch, runningCommit?.hash.slice(0, 7)].filter(Boolean).join("@") || undefined;
    }
    return app.containerImageSource ? shortImageLabel(app.containerImageSource) : undefined;
}

const trim = (value: number) => String(Number(value.toFixed(2)));

/** `0.5 CPU · 512 MB` from the reservation, else the cap; nothing when neither is set. */
export function resourceLabel(app: SummaryApp) {
    const cpu = app.cpuReservation ?? app.cpuLimit;
    const memory = app.memoryReservation ?? app.memoryLimit;
    const parts = [
        cpu ? `${trim(cpu / 1000)} CPU` : undefined,
        memory ? (memory >= 1024 ? `${trim(memory / 1024)} GB` : `${memory} MB`) : undefined,
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : undefined;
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
}: {
    app: SummaryApp;
    failed: boolean;
    vaultLink: ZeeliVaultLinkViewModel | null;
    undeployed?: string[];
    /** Whether deploying the undeployed changes builds the App; undefined says nothing about it. */
    needsBuild?: boolean;
}): SummaryAlert | undefined {
    // The pending changes carry the last deploy's failure as one more "change".
    const changes = undeployed?.filter((change) => change !== FAILED_DEPLOY_CHANGE) ?? [];
    if (failed || changes.length !== (undeployed?.length ?? 0))
        return { tone: "destructive", text: "Last deploy failed.", action: { label: "View", tab: "deployments" } };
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
