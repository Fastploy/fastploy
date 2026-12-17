import { IconCircleXFilled as UnlinkIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { ZeeliVaultInstallationView } from "@/shared/model/zeeli-vault.model";
import { LearnMore } from "@/web/components/custom/learn-more";
import { ZeeliVaultLogo } from "@/web/components/custom/provider-logos";
import { Button } from "@/web/components/ui/button";
import { DropdownMenuItem } from "@/web/components/ui/dropdown-menu";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useZeeliVaultInstall } from "./integration-actions";
import IntegrationCard, { IntegrationMenu, IntegrationRow, RowMark, ServiceState } from "./integration-card";

const DESCRIPTION = (
    <>
        Keep Environment secrets in Zeeli Vault. <LearnMore href="/docs/secrets" />
    </>
);

const MARK = <ZeeliVaultLogo alt="" className="size-5" />;

/** The card while Zeeli Vault answers, so the rest of Integrations never waits for it. */
export function ZeeliVaultCardLoading() {
    return (
        <IntegrationCard
            icon={MARK}
            title="Zeeli Vault"
            status={<ServiceState tone="off">Checking…</ServiceState>}
            description={DESCRIPTION}
        />
    );
}

/**
 * Zeeli Vault installed for the whole Organization, like the GitHub App: a Vault admin chooses the projects once,
 * and every Environment, including those an agent links with `fastploy link`, then reads its secrets from Vault.
 */
export default function ZeeliVaultCard({ view }: { view: ZeeliVaultInstallationView | null }) {
    const { connecting, connect } = useZeeliVaultInstall();
    return (
        <IntegrationCard
            icon={MARK}
            title="Zeeli Vault"
            status={view ? <InstallationState view={view} /> : undefined}
            description={DESCRIPTION}
            actions={
                <Button size="sm" variant="outline" onClick={Actions.handler(connect)} disabled={connecting}>
                    {view ? "Choose Vault projects" : "Connect"}
                </Button>
            }
        >
            {view && <Installation view={view} />}
        </IntegrationCard>
    );
}

function InstallationState({ view }: { view: ZeeliVaultInstallationView }) {
    if (view.problem) return <ServiceState tone="warn">Needs attention</ServiceState>;
    return (
        <ServiceState tone="ok" facts={[view.vaultOrganizationName]}>
            Connected
        </ServiceState>
    );
}

function Installation({ view }: { view: ZeeliVaultInstallationView }) {
    const { formatDate } = useDateFormat();
    const disconnectVault = useApiMutation(appContracts.disconnectZeeliVaultInstallation, { problems: "caller" });
    const disconnect = async () => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: `Disconnect ${view.vaultOrganizationName}?`,
            description: "Linked Environments switch to the variables stored in Fastploy.",
            okButton: "Disconnect",
        });
        if (confirmed)
            await Toast.fromMutation(
                () => disconnectVault.mutateAsync({}),
                ({ vaultError }) =>
                    vaultError
                        ? `Zeeli Vault disconnected here. ${vaultError} In Zeeli Vault, remove Fastploy under Settings.`
                        : "Zeeli Vault disconnected",
            );
    };
    const projects = view.reach?.selection === "all" ? "All Vault projects" : view.reach?.projectNames.join(", ");
    const connected = `Connected on ${formatDate(view.createdAt)}`;
    return (
        <IntegrationRow
            leading={
                <RowMark shape="round">
                    <ZeeliVaultLogo alt="" className="size-4" />
                </RowMark>
            }
            title={view.vaultOrganizationName}
            meta={view.problem ? connected : `${projects || "No Vault projects yet"} · ${connected}`}
            menu={
                <IntegrationMenu label="Zeeli Vault">
                    <DropdownMenuItem tone="destructive" onSelect={() => void disconnect()}>
                        <UnlinkIcon /> Disconnect
                    </DropdownMenuItem>
                </IntegrationMenu>
            }
        >
            {view.problem && <p className="text-copy-13 text-warning">{view.problem}</p>}
        </IntegrationRow>
    );
}
