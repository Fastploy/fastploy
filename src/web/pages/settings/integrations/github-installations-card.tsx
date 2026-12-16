import {
    IconArrowUpRight as ExternalIcon,
    IconBrandGithub as GithubIcon,
    IconCirclePlusFilled as PlusIcon,
    IconRefresh as RefreshIcon,
    IconUnlink as UnlinkIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { GitHubInstallationHealthModel } from "@/shared/model/github-app.model";
import { LearnMore } from "@/web/components/custom/learn-more";
import { Button } from "@/web/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/web/components/ui/dropdown-menu";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import IntegrationCard, { IntegrationMenu, IntegrationRow, RowMark, ServiceState } from "./integration-card";
import { useGitHubInstallations } from "./use-github-installations";

const connectionLabels = {
    checking: "Checking…",
    connected: "Connected",
    suspended: "Suspended",
    removed: "Uninstalled",
    unverified: "Couldn’t verify",
};

const accountTypeLabels: Record<string, string> = { User: "Personal account", Organization: "Organization" };
const selectionLabels: Record<string, string> = { all: "All repositories", selected: "Selected repositories" };

export default function GitHubInstallationsCard({
    configured,
    initialInstallations,
}: {
    configured: boolean;
    initialInstallations: GitHubInstallationHealthModel[];
}) {
    const { installations, refreshing, refresh } = useGitHubInstallations(initialInstallations);
    const installUrl = useApiMutation(appContracts.getGitHubInstallUrl);
    const connected = installations.filter((item) => item.connectionStatus === "connected").length;
    const checking = installations.some((item) => item.connectionStatus === "checking");
    const connect = async () => {
        try {
            window.location.assign((await installUrl.mutateAsync({})).url);
        } catch {
            /* The mutation showed the problem. */
        }
    };
    const problems = installations.filter(
        (item) => item.connectionStatus !== "connected" && item.connectionStatus !== "checking",
    ).length;
    return (
        <IntegrationCard
            icon={<GithubIcon />}
            title="GitHub"
            status={
                !configured ? (
                    "Isn't available on this Fastploy yet."
                ) : installations.length === 0 ? undefined : checking ? (
                    <ServiceState tone="off">Checking…</ServiceState>
                ) : (
                    <ServiceState
                        tone={connected === 0 ? "warn" : problems > 0 ? "warn" : "ok"}
                        facts={installations.map(({ accountLogin }) => accountLogin)}
                    >
                        {connected === 0 ? "Needs attention" : problems > 0 ? `${connected} connected` : "Connected"}
                    </ServiceState>
                )
            }
            description={
                <>
                    Deploys the repositories you choose on GitHub.{" "}
                    <LearnMore href="/docs/dashboard#what-the-github-app-can-access">What it can access</LearnMore>
                </>
            }
            actions={
                configured && (
                    <Button variant="outline" size="sm" onClick={Actions.handler(connect)}>
                        {installations.length > 0 ? (
                            <>
                                <PlusIcon /> Add GitHub account
                            </>
                        ) : (
                            "Connect"
                        )}
                    </Button>
                )
            }
        >
            {installations.length > 0 &&
                installations.map((installation) => (
                    <InstallationRow
                        key={installation.id}
                        installation={installation}
                        refreshing={refreshing}
                        onRefresh={refresh}
                    />
                ))}
        </IntegrationCard>
    );
}

/** The account's GitHub avatar, or its initial when the avatar can't load. */
function AccountAvatar({ login }: { login: string }) {
    const [failed, setFailed] = useState(false);
    return (
        <RowMark shape="round">
            {failed ? (
                <span>{Array.from(login)[0]?.toUpperCase() ?? "G"}</span>
            ) : (
                <img
                    src={`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?size=64`}
                    alt=""
                    width={32}
                    height={32}
                    className="size-full rounded-full object-cover"
                    onError={() => setFailed(true)}
                />
            )}
        </RowMark>
    );
}

function InstallationRow({
    installation,
    refreshing,
    onRefresh,
}: {
    installation: GitHubInstallationHealthModel;
    refreshing: boolean;
    onRefresh: () => Promise<void>;
}) {
    const removeInstallation = useApiMutation(appContracts.removeGitHubInstallation);
    const remove = async () => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: `Remove ${installation.accountLogin}?`,
            description: "Apps using it must switch first. GitHub keeps the app installed.",
            okButton: "Remove",
        });
        if (!confirmed) return;
        try {
            await removeInstallation.mutateAsync({ body: { id: installation.id } });
            await onRefresh();
        } catch {
            /* The mutation showed the problem. */
        }
    };
    const status = installation.connectionStatus;
    const canManage = !!installation.managementUrl && status !== "removed";
    return (
        <IntegrationRow
            leading={<AccountAvatar login={installation.accountLogin} />}
            title={installation.accountLogin}
            meta={`${accountTypeLabels[installation.accountType] ?? installation.accountType} · ${
                selectionLabels[installation.repositorySelection] ?? installation.repositorySelection
            }`}
            status={
                <ServiceState tone={status === "connected" ? "ok" : status === "checking" ? "off" : "warn"}>
                    {connectionLabels[status]}
                </ServiceState>
            }
            menu={
                <IntegrationMenu label={`${installation.accountLogin} connection`}>
                    {canManage && (
                        <DropdownMenuItem asChild>
                            <a href={installation.managementUrl} target="_blank" rel="noreferrer">
                                <ExternalIcon />
                                <span className="flex-1">Manage on GitHub</span>
                                <span className="text-copy-13 text-muted-foreground">Repositories</span>
                            </a>
                        </DropdownMenuItem>
                    )}
                    <DropdownMenuItem disabled={refreshing} onSelect={() => void onRefresh()}>
                        <RefreshIcon /> Check connection
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem tone="destructive" onSelect={() => void remove()}>
                        <UnlinkIcon /> Remove connection
                    </DropdownMenuItem>
                </IntegrationMenu>
            }
        />
    );
}
