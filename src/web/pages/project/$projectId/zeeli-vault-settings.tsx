import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { formatRelativeTime } from "@/shared/format/date";
import {
    type ZeeliVaultChoice,
    type ZeeliVaultConnectOutcome,
    type ZeeliVaultLinkViewModel,
    zeeliVaultConnectMessages,
    zeeliVaultConnectOutcome,
} from "@/shared/model/zeeli-vault.model";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Label } from "@/web/components/ui/label";
import { Link } from "@/web/components/ui/link";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Switch } from "@/web/components/ui/switch";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

/** Whether Zeeli Vault just sent this person back, so Environment settings open with the result. */
export function useReturnedFromZeeliVault(canManage: boolean) {
    const outcome = zeeliVaultConnectOutcome(useSearchParams().get("zeeliVault"));
    return canManage && outcome !== undefined;
}

/** The Environment's Zeeli Vault link inside Environment settings, with the result of a connection that just ended. */
export function ZeeliVaultSettings({
    environmentId,
    environmentName,
    link,
}: {
    environmentId: string;
    environmentName: string;
    link?: ZeeliVaultLinkViewModel | null;
}) {
    const outcome = zeeliVaultConnectOutcome(useSearchParams().get("zeeliVault"));
    const [notice] = useState(outcome);
    useRemoveSearchParam("zeeliVault", outcome !== undefined);
    return (
        <section aria-labelledby="zeeli-vault-title" className="space-y-3 rounded-lg border bg-card p-4">
            <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-1">
                    <h3 id="zeeli-vault-title" className="flex items-center gap-2 text-heading-14">
                        Zeeli Vault
                        {link?.disconnectedAt && (
                            <StatusBadge tone="destructive" size="sm">
                                Disconnected
                            </StatusBadge>
                        )}
                    </h3>
                    <p className="text-copy-13 text-muted-foreground">
                        {link
                            ? `${link.vaultOrganizationName} / ${link.vaultProjectName} / ${link.vaultEnvironmentName}`
                            : "Load secrets from Zeeli Vault."}
                    </p>
                </div>
            </div>
            {!link && <LinkControl environmentId={environmentId} environmentName={environmentName} />}
            {notice && <ConnectNotice outcome={notice} />}
            {link && <LinkDetails environmentId={environmentId} link={link} />}
        </section>
    );
}

/** Shows how a connection ended when Zeeli Vault could not name an Environment of this user. */
export function ZeeliVaultConnectNotice() {
    const outcome = zeeliVaultConnectOutcome(useSearchParams().get("zeeliVault"));
    return outcome ? <ConnectNotice outcome={outcome} /> : null;
}

function ConnectNotice({ outcome }: { outcome: ZeeliVaultConnectOutcome }) {
    return (
        <Alert variant={outcome === "connected" ? "default" : "destructive"}>
            <AlertDescription>{zeeliVaultConnectMessages[outcome]}</AlertDescription>
        </Alert>
    );
}

/**
 * With Zeeli Vault connected for the Organization, the Environment links to a Vault environment it reaches
 * without leaving Fastploy. Otherwise Vault asks for this one Environment in the browser.
 */
function LinkControl({ environmentId, environmentName }: { environmentId: string; environmentName: string }) {
    const { data, isError } = useApiQuery(appContracts.getZeeliVaultChoices);
    if (!data && !isError) return null;
    const choices = data?.choices ?? null;
    if (choices === null) return <ConnectButton environmentId={environmentId} />;
    if (choices.length === 0)
        return (
            <p className="text-copy-13 text-muted-foreground">
                No Vault projects shared yet. Choose them in{" "}
                <Link href="/settings/integrations" className="text-foreground underline underline-offset-2">
                    Settings → Integrations
                </Link>
                .
            </p>
        );
    return <VaultPicker environmentId={environmentId} environmentName={environmentName} choices={choices} />;
}

const choiceKey = ({ projectId, environmentId }: ZeeliVaultChoice) => `${projectId}/${environmentId}`;

function VaultPicker({
    environmentId,
    environmentName,
    choices,
}: {
    environmentId: string;
    environmentName: string;
    choices: ZeeliVaultChoice[];
}) {
    const linkVault = useApiMutation(appContracts.linkZeeliVault, { problems: "caller" });
    const named = choices.find((choice) => choice.environmentName.toLowerCase() === environmentName.toLowerCase());
    const [picked, setPicked] = useState(named && choiceKey(named));
    const pending = linkVault.isPending;
    const choice = choices.find((item) => choiceKey(item) === picked);
    const link = async () => {
        if (!choice) return;
        await Toast.fromMutation(
            () =>
                linkVault.mutateAsync({
                    params: { environmentId },
                    body: { vaultProjectId: choice.projectId, vaultEnvironmentId: choice.environmentId },
                }),
            `Zeeli Vault linked to ${choice.projectName} / ${choice.environmentName}`,
        );
    };
    return (
        <div className="flex flex-wrap items-center gap-2">
            <Select value={picked} onValueChange={setPicked}>
                <SelectTrigger className="min-w-0 flex-1" aria-label="Vault environment">
                    <SelectValue placeholder="Choose a Vault environment" />
                </SelectTrigger>
                <SelectContent>
                    {choices.map((item) => (
                        <SelectItem key={choiceKey(item)} value={choiceKey(item)}>
                            {item.projectName} / {item.environmentName}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            <Button type="button" size="sm" disabled={!choice || pending} onClick={Actions.handler(link)}>
                Link
            </Button>
        </div>
    );
}

function ConnectButton({ environmentId }: { environmentId: string }) {
    const start = useApiMutation(appContracts.connectZeeliVault, { problems: "caller" });
    const pending = start.isPending;
    // Stays disabled while the browser leaves for Vault, so a second click cannot start another request.
    const [leaving, setLeaving] = useState(false);
    const connect = async () => {
        const started = await Toast.fromMutation(
            () => start.mutateAsync({ params: { environmentId } }),
            "Opening Zeeli Vault…",
        );
        if (!started) return;
        setLeaving(true);
        window.location.assign(started.url);
    };
    return (
        <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending || leaving}
            onClick={Actions.handler(connect)}
        >
            Connect Zeeli Vault
        </Button>
    );
}

function LinkDetails({ environmentId, link }: { environmentId: string; link: ZeeliVaultLinkViewModel }) {
    const { formatDateTime } = useDateFormat();
    const [confirming, setConfirming] = useState(false);
    const unlink = useApiMutation(appContracts.disconnectZeeliVault, { problems: "caller" });
    const autoDeploy = useApiMutation(appContracts.setZeeliVaultAutoDeploy, { problems: "caller" });
    const pending = unlink.isPending || autoDeploy.isPending;
    const disconnect = async () => {
        try {
            const { vaultError } = await unlink.mutateAsync({ params: { environmentId } });
            toast.success(
                vaultError
                    ? `Disconnected in Fastploy. ${vaultError} Remove the link in Zeeli Vault too.`
                    : "Zeeli Vault disconnected",
            );
        } catch (error) {
            toast.error(presentFailure(error).summary);
        }
    };
    const setAutoDeploy = (checked: boolean) =>
        Toast.fromMutation(
            () => autoDeploy.mutateAsync({ params: { environmentId }, body: { autoDeploy: checked } }),
            checked ? "Deploy on Vault change on" : "Deploy on Vault change off",
        );
    return (
        <>
            <dl className="space-y-1 text-copy-13">
                <LinkFact label="Version">{link.latestVersion ?? "Not read yet"}</LinkFact>
                <LinkFact
                    label="Last checked"
                    title={link.lastCheckedAt ? formatDateTime(link.lastCheckedAt) : undefined}
                >
                    {link.lastCheckedAt ? formatRelativeTime(link.lastCheckedAt) : "Never"}
                </LinkFact>
                {link.lastError && (
                    <LinkFact label="Last error" className="text-danger">
                        {link.lastError}
                    </LinkFact>
                )}
            </dl>
            {link.disconnectedAt && (
                <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-3 py-3">
                    <AlertDescription>Vault removed this link, so deploys fail. Reconnect Vault.</AlertDescription>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={pending}
                        onClick={Actions.handler(disconnect)}
                    >
                        Reconnect
                    </Button>
                </Alert>
            )}
            <div className="flex items-center justify-between gap-6">
                <div className="flex items-center gap-2">
                    <Label htmlFor="zeeli-vault-auto-deploy">Deploy when Vault values change</Label>
                    <HelpHint>
                        Checked every minute. When off, changed Apps wait in the deploy bar on the canvas.
                    </HelpHint>
                </div>
                <Switch
                    id="zeeli-vault-auto-deploy"
                    checked={link.autoDeploy}
                    disabled={pending}
                    onCheckedChange={Actions.handler(setAutoDeploy)}
                />
            </div>
            {confirming ? (
                <div className="flex flex-wrap items-center gap-2">
                    <p className="flex-1 text-copy-13 text-muted-foreground">Deploys stop getting Vault secrets.</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(false)}>
                        Cancel
                    </Button>
                    <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={pending}
                        onClick={Actions.handler(disconnect)}
                    >
                        Disconnect
                    </Button>
                </div>
            ) : (
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(true)}>
                    Disconnect
                </Button>
            )}
        </>
    );
}

function LinkFact({
    label,
    title,
    className,
    children,
}: {
    label: string;
    title?: string;
    className?: string;
    children: ReactNode;
}) {
    return (
        <div className="flex gap-4">
            <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
            <dd title={title} className={className}>
                {children}
            </dd>
        </div>
    );
}

/** Drops a one-time query parameter once shown, so a reload does not show its message again. */
function useRemoveSearchParam(name: string, present: boolean) {
    useEffect(() => {
        if (!present) return;
        const params = new URLSearchParams(window.location.search);
        params.delete(name);
        window.history.replaceState(null, "", `?${params}`);
    }, [present, name]);
}
