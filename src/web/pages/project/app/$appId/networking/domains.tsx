import {
    IconPencil as EditIcon,
    IconSparkles as GenerateIcon,
    IconExternalLink as OpenIcon,
    IconPlus as Plus,
    IconRefresh as RefreshIcon,
    IconTrash as TrashIcon,
} from "@tabler/icons-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { domainContracts } from "@/shared/contracts/app/domains";
import { appDomainStatusZodModel } from "@/shared/model/app-domain.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { cloudflareCovers } from "@/shared/model/domain.model";
import { describeStatus } from "@/shared/status/registry";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { DataTableHeader } from "@/web/components/custom/data-table-header";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Switch } from "@/web/components/ui/switch";
import { Table, TableBody, TableCell, TableRow } from "@/web/components/ui/table";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { FileMark, useFileGuardedMutation } from "../managed-by-file";
import DomainEditDialog from "./domain-edit-dialog";
import { DomainProgress } from "./domain-progress";

type AppDomain = AppExtendedModel["domains"][number];

/** The App's domains (with path prefixes) that reach it over automatic HTTPS: its generated domain and custom domains. */
export default function AppDomainsList({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedMutation(app.id);
    const deleteAppDomain = useApiMutation(domainContracts.deleteAppDomain, { problems: "caller" });
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const ports = app.appPorts.map(({ port }) => port);

    const remove = async (appDomain: AppDomain) => {
        const confirmed = await openConfirmDialog({
            title: `Remove ${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}?`,
            description: appDomain.domain?.cloudflareZoneId
                ? "Fastploy also removes the DNS records it wrote for it in Cloudflare."
                : "DNS records at your provider stay as they are.",
            okButton: "Remove domain",
        });
        if (confirmed)
            await guarded(["domains"], () =>
                Toast.fromMutation(
                    () => deleteAppDomain.mutateAsync({ params: { appId: app.id, appDomainId: appDomain.id } }),
                    "Domain removed",
                ),
            );
    };

    return (
        <CollectionCard
            title="Domains"
            titleAccessory={<FileMark fields={["domains"]} />}
            description={null}
            empty="No domains yet."
            count={app.domains.length}
            action={
                !readonly && (
                    <div className="flex flex-wrap gap-2">
                        {!app.domains.some(({ domainId }) => domainId === null) && <GenerateDomainButton app={app} />}
                        <DomainEditDialog appId={app.id} ports={ports}>
                            <Button variant="outline" size="sm">
                                <Plus /> Add custom domain
                            </Button>
                        </DomainEditDialog>
                    </div>
                )
            }
        >
            <Table>
                <DataTableHeader
                    columns={[
                        "Domain",
                        { label: "Port", className: "w-[90px]" },
                        { label: "Status", className: "w-[180px]" },
                        ...(readonly ? [] : [{ label: "Actions", srOnly: true, className: "w-[100px]" }]),
                    ]}
                />
                <TableBody>
                    {app.domains.map((appDomain) => (
                        <TableRow key={appDomain.id}>
                            <TableCell className="min-w-0">
                                <AppDomainAddress appDomain={appDomain} readonly={readonly} />
                            </TableCell>
                            <TableCell className="font-mono text-copy-13 text-muted-foreground">
                                {appDomain.port}
                            </TableCell>
                            <TableCell>
                                <AppDomainStatusBadge appDomain={appDomain} />
                            </TableCell>
                            {!readonly && (
                                <TableCell>
                                    <div className="flex gap-1">
                                        <DomainEditDialog appId={app.id} appDomain={appDomain} ports={ports}>
                                            <Button variant="ghost" size="icon" aria-label="Edit domain">
                                                <EditIcon />
                                            </Button>
                                        </DomainEditDialog>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label="Remove domain"
                                            onClick={Actions.handler(() => remove(appDomain))}
                                        >
                                            <TrashIcon />
                                        </Button>
                                    </div>
                                </TableCell>
                            )}
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </CollectionCard>
    );
}

/** Generate domain: a domain below the Compute's domain, live over HTTPS without any DNS work. */
function GenerateDomainButton({ app }: { app: AppExtendedModel }) {
    const guarded = useFileGuardedMutation(app.id);
    const generate = useApiMutation(domainContracts.generateAppDomain, { problems: "caller" });
    const run = () =>
        guarded(["domains"], () =>
            Toast.fromMutation(() => generate.mutateAsync({ params: { appId: app.id } }), "Domain generated"),
        );
    return (
        <Button variant="outline" size="sm" disabled={generate.isPending} onClick={Actions.handler(run)}>
            <GenerateIcon /> Generate domain
        </Button>
    );
}

function AppDomainAddress({ appDomain, readonly }: { appDomain: AppDomain; readonly: boolean }) {
    const address = `${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}`;
    const status = appDomainStatusZodModel.parse(appDomain.status);
    const managed = !!appDomain.domain?.cloudflareZoneId;
    // The steps and the badge show where it stands; the message says what is left, why a certificate waits, and
    // that a stopped App serves it once started, and once a started App's Replicas are ready.
    const showMessage =
        status === "ERROR" ||
        status === "APP_STOPPED" ||
        status === "STARTING" ||
        status === "PENDING_VERIFICATION" ||
        status === "ISSUING_CERTIFICATE" ||
        (status === "PENDING_DNS" && !!appDomain.domainId);
    return (
        <div className="flex min-w-0 flex-col gap-2">
            <span className="flex min-w-0 items-center gap-2">
                {status === "ACTIVE" ? (
                    <a
                        href={`https://${appDomain.hostname}${appDomain.pathPrefix}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-w-0 items-center gap-2 font-mono text-copy-13 hover:underline"
                    >
                        <span className="truncate" title={address}>
                            {address}
                        </span>
                        <OpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    </a>
                ) : (
                    <span className="truncate font-mono text-copy-13" title={address}>
                        {address}
                    </span>
                )}
            </span>
            {appDomain.domain?.cloudflareZoneId && (
                <CloudflareProxy
                    appDomain={appDomain}
                    zoneName={appDomain.domain.cloudflareZoneName}
                    readonly={readonly}
                />
            )}
            {status !== "ACTIVE" && (
                <DomainProgress status={status} customDomain={!!appDomain.domainId} managed={managed} />
            )}
            {showMessage && appDomain.statusMessage && (
                <span className="max-w-xl text-copy-13 text-muted-foreground">{appDomain.statusMessage}</span>
            )}
        </div>
    );
}

/**
 * Sends a domain in the Organization's Cloudflare zone through Cloudflare's proxy. Cloudflare's free certificate covers
 * the zone and one level below it, so deeper domains stay direct.
 */
function CloudflareProxy({
    appDomain,
    zoneName,
    readonly,
}: {
    appDomain: AppDomain;
    zoneName: string | null | undefined;
    readonly: boolean;
}) {
    const id = useId();
    const setProxied = useApiMutation(domainContracts.setAppDomainCloudflareProxied, { problems: "caller" });
    const covered = cloudflareCovers(appDomain.hostname, zoneName);
    const toggle = (next: boolean) =>
        Toast.fromMutation(
            () =>
                setProxied.mutateAsync({
                    params: { appId: appDomain.appId, appDomainId: appDomain.id },
                    body: { proxied: next },
                }),
            next ? "Traffic now goes through Cloudflare" : "Traffic now goes straight to your Servers",
        );
    return (
        <span className="flex items-center gap-2">
            <CloudflareLogo alt="" className="h-auto w-4 shrink-0" />
            <label htmlFor={id} className="text-copy-13 text-muted-foreground">
                {covered ? "Through Cloudflare" : "Direct"}
            </label>
            {covered && (
                <Switch
                    id={id}
                    checked={appDomain.cloudflareProxied}
                    disabled={readonly || setProxied.isPending}
                    onCheckedChange={Actions.handler(toggle)}
                />
            )}
            <HelpHint label="About Cloudflare's proxy">
                {covered
                    ? "Through Cloudflare, uploads over 100 MB and responses slower than 2 minutes fail."
                    : "Cloudflare's free certificate covers one level below the zone, so this domain stays direct."}
            </HelpHint>
        </span>
    );
}

function AppDomainStatusBadge({ appDomain }: { appDomain: AppDomain }) {
    // What "Check again" found, shown at once; the page catches up on the refresh.
    const [checked, setChecked] = useState<{ from: string; status: string }>();
    const current = checked?.from === appDomain.status ? checked.status : appDomain.status;
    const status = appDomainStatusZodModel.parse(current);
    const check = useApiMutation(domainContracts.checkAppDomain, {
        onSuccess: (result) => {
            // Only a live domain is good news; anything else says what it still waits for.
            if (result.status === "ACTIVE") toast.success(result.message);
            else toast.info(result.message || describeStatus("appDomain", result.status).label);
            setChecked({ from: appDomain.status, status: result.status });
        },
    });
    return (
        <div className="flex items-center gap-1">
            <StatusBadge object="appDomain" status={status} />
            {status !== "ACTIVE" && (
                <Button
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={`Check ${appDomain.hostname} again`}
                    onClick={() => check.mutate({ params: { appId: appDomain.appId, appDomainId: appDomain.id } })}
                >
                    <RefreshIcon className="size-3.5" />
                </Button>
            )}
        </div>
    );
}
