import { IconUnlink as UnlinkIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { ZeeliVaultInstallationView } from "@/shared/model/zeeli-vault.model";
import { LearnMore } from "@/web/components/custom/learn-more";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { DropdownMenuItem } from "@/web/components/ui/dropdown-menu";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useConnectRedirect } from "./integration-actions";
import IntegrationCard, { IntegrationMenu, IntegrationRow, IntegrationRows, RowMark } from "./integration-card";

const DESCRIPTION = (
    <>
        Keep Environment secrets in Zeeli Vault. <LearnMore href="/docs/secrets" />
    </>
);

/** The card while Zeeli Vault answers, so the rest of Integrations never waits for it. */
export function ZeeliVaultCardLoading() {
    return (
        <IntegrationCard
            icon={<ProductIcon.variables />}
            title="Zeeli Vault"
            status={
                <StatusBadge size="sm" busy>
                    Checking
                </StatusBadge>
            }
            description={DESCRIPTION}
        />
    );
}

/**
 * Zeeli Vault installed for the whole Organization, like the GitHub App: a Vault admin chooses the projects once,
 * and every Environment, including those an agent links with `fastploy link`, then reads its secrets from Vault.
 */
export default function ZeeliVaultCard({ view }: { view: ZeeliVaultInstallationView | null }) {
    const { connecting, connect } = useConnectRedirect(appContracts.startZeeliVaultInstall);
    return (
        <IntegrationCard
            icon={<ProductIcon.variables />}
            title="Zeeli Vault"
            status={<InstallationBadge view={view} />}
            description={DESCRIPTION}
            actions={
                <Button
                    size="sm"
                    variant={view ? "outline" : "default"}
                    onClick={Actions.handler(connect)}
                    disabled={connecting}
                >
                    {view ? "Choose Vault projects" : "Connect Zeeli Vault"}
                </Button>
            }
        >
            {view && <Installation view={view} />}
        </IntegrationCard>
    );
}

function InstallationBadge({ view }: { view: ZeeliVaultInstallationView | null }) {
    if (!view) return <StatusBadge tone="neutral">Not connected</StatusBadge>;
    if (view.problem) return <StatusBadge tone="warning">Needs attention</StatusBadge>;
    return <StatusBadge tone="success">Connected</StatusBadge>;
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
        <IntegrationRows>
            <IntegrationRow
                leading={
                    <RowMark shape="round">
                        <ProductIcon.variables />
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
        </IntegrationRows>
    );
}
