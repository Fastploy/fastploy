import { IconPlus as PlusIcon, IconUnlink as UnlinkIcon } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { DateFormat } from "@/shared/format/date";
import type { CloudflareConnectionItem, CloudflareConnectionView } from "@/shared/model/cloudflare.model";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { Button } from "@/web/components/ui/button";
import { DropdownMenuItem } from "@/web/components/ui/dropdown-menu";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { useCloudflareConnect } from "./integration-actions";
import IntegrationCard, {
    ConnectedCount,
    IntegrationMenu,
    IntegrationRow,
    IntegrationRows,
    RowMark,
} from "./integration-card";
import { ReconnectCloudflare } from "./reconnect-cloudflare";

const DESCRIPTION = "Manage DNS for your domains and create R2 buckets for Backups.";
const DISCONNECT_NOTE =
    "Its domains keep their DNS records in Cloudflare, and you maintain them by hand from now on. Storage Connections to its R2 buckets keep working.";

/** The card while Cloudflare answers, so the rest of Integrations never waits for it. */
export function CloudflareCardLoading() {
    return (
        <IntegrationCard
            icon={<CloudflareLogo alt="" className="h-auto w-6" />}
            title="Cloudflare"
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
 * The Organization's Cloudflare accounts, one row each, from every Cloudflare login connected. Shown only on
 * platforms that have a Cloudflare OAuth client.
 */
export default function CloudflareCard({ view }: { view: CloudflareConnectionView }) {
    // Cloudflare's consent page lists the accounts of the login signed in there; the grant it returns is
    // added beside the others, or replaces that login's earlier one.
    const { connecting, connect } = useCloudflareConnect();
    if (!view.available) return null;
    const { connections } = view;

    return (
        <IntegrationCard
            icon={<CloudflareLogo alt="" className="h-auto w-6" />}
            title="Cloudflare"
            status={<ConnectionsBadge connections={connections} />}
            description={DESCRIPTION}
            actions={
                connections.length > 0 ? (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                size="sm"
                                variant="outline"
                                onClick={Actions.handler(connect)}
                                disabled={connecting}
                            >
                                <PlusIcon /> Add Cloudflare account
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-64">
                            Cloudflare lists the accounts of the login you're signed in with there. To add another
                            login's accounts, sign in with it on Cloudflare first.
                        </TooltipContent>
                    </Tooltip>
                ) : (
                    <Button size="sm" onClick={Actions.handler(connect)} disabled={connecting}>
                        Connect Cloudflare
                    </Button>
                )
            }
        >
            {connections.length > 0 && (
                <IntegrationRows>
                    {connections.map((connection) =>
                        connection.problem ? (
                            <ProblemRow
                                key={connection.id}
                                connection={connection}
                                connecting={connecting}
                                onConnect={Actions.handler(connect)}
                            />
                        ) : (
                            <AccountRows key={connection.id} connection={connection} />
                        ),
                    )}
                </IntegrationRows>
            )}
        </IntegrationCard>
    );
}

const mark = (
    <RowMark shape="round">
        <CloudflareLogo alt="" className="h-auto w-4" />
    </RowMark>
);

/** The date first, as Zeeli Vault's row has it, so a narrow row cuts off the name rather than the date. */
function connectedLine({ connectedBy, connectedAt }: CloudflareConnectionItem, formatDate: DateFormat["formatDate"]) {
    return `Connected on ${formatDate(connectedAt)}${connectedBy ? ` by ${connectedBy}` : ""}`;
}

/** One row per account a login reaches, each disconnected on its own. */
function AccountRows({ connection }: { connection: CloudflareConnectionItem }) {
    const { formatDate } = useDateFormat();
    const disconnectAccount = useApiMutation(appContracts.disconnectCloudflare, { problems: "caller" });
    const disconnect = async (account: { id: string; name: string }) => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: `Disconnect ${account.name}?`,
            description: DISCONNECT_NOTE,
            okButton: "Disconnect",
        });
        if (confirmed)
            await Toast.fromMutation(
                () => disconnectAccount.mutateAsync({ body: { connectionId: connection.id, accountId: account.id } }),
                "Cloudflare account disconnected",
            );
    };
    return connection.accounts.map((account, index) => (
        <IntegrationRow
            key={account.id}
            leading={mark}
            title={
                <Tooltip>
                    <TooltipTrigger asChild>
                        <span className="cursor-default">{account.name}</span>
                    </TooltipTrigger>
                    <TooltipContent className="font-mono">{account.id}</TooltipContent>
                </Tooltip>
            }
            meta={connectedLine(connection, formatDate)}
            status={
                <StatusBadge size="sm" tone="success">
                    Connected
                </StatusBadge>
            }
            menu={
                <IntegrationMenu label={account.name}>
                    <DropdownMenuItem tone="destructive" onSelect={() => void disconnect(account)}>
                        <UnlinkIcon /> Disconnect
                    </DropdownMenuItem>
                </IntegrationMenu>
            }
        >
            {/* One grant covers every account of the login, so its first row says what it leaves out. */}
            {index === 0 && connection.missingScopes.length > 0 && (
                <ReconnectCloudflare
                    scopes={connection.missingScopes}
                    message={
                        connection.scopesUnknown
                            ? "Cloudflare did not say which permissions it granted, so Fastploy uses none of the optional ones. Reconnect Cloudflare to try again."
                            : undefined
                    }
                />
            )}
        </IntegrationRow>
    ));
}

/** The accounts a login uses, by the names Cloudflare last gave them, their IDs on hover. */
function LoginTitle({ accounts }: { accounts: CloudflareConnectionItem["accounts"] }) {
    if (accounts.length === 0) return "Cloudflare login";
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="cursor-default">{accounts.map(({ id, name }) => name || id).join(", ")}</span>
            </TooltipTrigger>
            <TooltipContent className="font-mono">{accounts.map(({ id }) => id).join(", ")}</TooltipContent>
        </Tooltip>
    );
}

/** The domains a login writes records for, the first few by name, so the row says which login it is. */
function domainsLine(domains: string[]): string | null {
    if (domains.length === 0) return null;
    const shown = domains.slice(0, 3).join(", ");
    return domains.length > 3 ? `DNS for ${shown} and ${domains.length - 3} more` : `DNS for ${shown}`;
}

/** A login Fastploy cannot use right now, why, and how to fix it. */
function ProblemRow({
    connection,
    connecting,
    onConnect,
}: {
    connection: CloudflareConnectionItem;
    connecting: boolean;
    onConnect: () => void;
}) {
    const { formatDate } = useDateFormat();
    const disconnectLogin = useApiMutation(appContracts.disconnectCloudflare, { problems: "caller" });
    const disconnect = async () => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: "Disconnect this Cloudflare login?",
            description: DISCONNECT_NOTE,
            okButton: "Disconnect",
        });
        if (confirmed)
            await Toast.fromMutation(
                () => disconnectLogin.mutateAsync({ body: { connectionId: connection.id } }),
                "Cloudflare disconnected",
            );
    };
    const domains = domainsLine(connection.domains);
    return (
        <IntegrationRow
            leading={mark}
            title={<LoginTitle accounts={connection.accounts} />}
            meta={connectedLine(connection, formatDate)}
            status={
                connection.reconnect ? (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button size="sm" onClick={onConnect} disabled={connecting}>
                                Connect again
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-64">
                            Sign in on Cloudflare with the login that owns these accounts first: Cloudflare lists the
                            accounts of the login you're signed in with.
                        </TooltipContent>
                    </Tooltip>
                ) : (
                    <StatusBadge size="sm">Checking later</StatusBadge>
                )
            }
            menu={
                <IntegrationMenu label={`Cloudflare login by ${connection.connectedBy ?? "a member"}`}>
                    <DropdownMenuItem tone="destructive" onSelect={() => void disconnect()}>
                        <UnlinkIcon /> Disconnect
                    </DropdownMenuItem>
                </IntegrationMenu>
            }
        >
            {domains && <p className="text-copy-13 text-muted-foreground">{domains}</p>}
            <p className={cn("text-copy-13", connection.reconnect ? "text-warning" : "text-muted-foreground")}>
                {connection.problem}
            </p>
        </IntegrationRow>
    );
}

function ConnectionsBadge({ connections }: { connections: CloudflareConnectionItem[] }) {
    if (connections.length === 0) return <StatusBadge size="sm">Not connected</StatusBadge>;
    if (connections.some(({ reconnect }) => reconnect))
        return (
            <StatusBadge size="sm" tone="warning">
                Needs attention
            </StatusBadge>
        );
    // Cloudflare did not answer this time; the connections still stand.
    if (connections.some(({ problem }) => problem)) return <StatusBadge size="sm">Checking later</StatusBadge>;
    return <ConnectedCount count={connections.reduce((count, { accounts }) => count + accounts.length, 0)} />;
}
