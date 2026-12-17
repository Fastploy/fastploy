import { IconExternalLinkFilled as OpenIcon, IconRefresh as RefreshIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { OutputOf } from "@/shared/api/client";
import { domainContracts } from "@/shared/contracts/app/domains";
import { describeStatus } from "@/shared/status/registry";
import { LearnMore } from "@/web/components/custom/learn-more";
import { CloudflareLogo } from "@/web/components/custom/provider-logos";
import { Button } from "@/web/components/ui/button";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { DnsRecords } from "@/web/pages/domains/dns-records";
import { useCloudflareConnect } from "@/web/pages/settings/integrations/integration-actions";
import { DomainProgress } from "./domain-progress";

type Setup = OutputOf<typeof domainContracts.getAppDomainSetup>;

/** Public DNS and the minute's checks move a domain on; reading again this often shows each step soon after. */
const READ_AGAIN_MS = 10_000;

/**
 * Where a custom domain stands and what it still needs, read again until it is live: nothing in a zone Fastploy
 * manages, Connect Cloudflare for a domain whose nameservers are Cloudflare's, and otherwise the records to add.
 */
export function DomainSetup({ appId, appDomainId }: { appId: string; appDomainId: string }) {
    const setup = useApiQuery(
        domainContracts.getAppDomainSetup,
        { params: { appId, appDomainId } },
        { refetchInterval: ({ state }) => (state.data?.status === "ACTIVE" ? false : READ_AGAIN_MS) },
    );
    if (!setup.data)
        return (
            <p role="status" className="text-copy-13 text-muted-foreground">
                {setup.error ? presentFailure(setup.error).summary : "Reading DNS…"}
            </p>
        );
    return <SetupState appId={appId} appDomainId={appDomainId} setup={setup.data} />;
}

function SetupState({ appId, appDomainId, setup }: { appId: string; appDomainId: string; setup: Setup }) {
    const live = setup.status === "ACTIVE";
    return (
        <section aria-label={`Setting up ${setup.hostname}`} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                {live ? (
                    <a
                        href={`https://${setup.hostname}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-w-0 items-center gap-2 break-all font-mono text-copy-13 hover:underline"
                    >
                        {setup.hostname}
                        <OpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    </a>
                ) : (
                    <span className="min-w-0 break-all font-mono text-copy-13">{setup.hostname}</span>
                )}
                <span className="flex items-center gap-1">
                    <StatusBadge object="appDomain" status={setup.status} />
                    {!live && <CheckAgain appId={appId} appDomainId={appDomainId} hostname={setup.hostname} />}
                </span>
            </div>
            {!live && (
                <DomainProgress
                    status={setup.status}
                    customDomain={setup.provider !== "GENERATED"}
                    managed={setup.provider === "MANAGED"}
                />
            )}
            {!live && <Provider appDomainId={appDomainId} setup={setup} />}
        </section>
    );
}

/** Who adds the records: Fastploy in a connected Cloudflare zone, otherwise the person, maybe after connecting. */
function Provider({ appDomainId, setup }: { appDomainId: string; setup: Setup }) {
    if (setup.provider === "GENERATED") return null;
    if (setup.provider === "MANAGED")
        return (
            <p className="text-copy-13 text-muted-foreground">
                Fastploy adds the DNS records in Cloudflare. Nothing to do.
            </p>
        );
    const waiting = setup.records.filter(({ state }) => state !== "FOUND" && state !== "PROXIED");
    return (
        <>
            {setup.offerCloudflare && <ConnectCloudflare appDomainId={appDomainId} setup={setup} />}
            {setup.askAdminForCloudflare && (
                <p className="text-copy-13 text-muted-foreground">
                    {setup.domainName} is on Cloudflare. Ask an admin to connect Cloudflare and Fastploy adds the
                    records.
                </p>
            )}
            {setup.records.length > 0 && (
                <>
                    <p className="text-copy-13 text-muted-foreground">
                        {waiting.length === 0
                            ? "DNS records found."
                            : `${setup.offerCloudflare ? "Or add" : "Add"} ${setup.records.length === 1 ? "this record" : "these records"} at your DNS provider.`}{" "}
                        <LearnMore href="/docs/domains" />
                    </p>
                    <DnsRecords domainName={setup.domainName ?? ""} records={setup.records} />
                </>
            )}
            {setup.records.length === 0 && setup.statusMessage && (
                <p className="text-copy-13 text-muted-foreground">{setup.statusMessage}</p>
            )}
        </>
    );
}

/** The query parameter that reopens Add custom domain on this App domain's setup after connecting Cloudflare. */
export const SETUP_PARAM = "domainSetup";

/**
 * The domain's nameservers are Cloudflare's: connecting the account that holds it writes the records, then comes back
 * to this page with the dialog open on the same domain.
 */
function ConnectCloudflare({ appDomainId, setup }: { appDomainId: string; setup: Setup }) {
    const search = new URLSearchParams(window.location.search);
    search.set(SETUP_PARAM, appDomainId);
    const { connecting, connect } = useCloudflareConnect(`${window.location.pathname}?${search}`);
    const adding = setup.offerCloudflare === "add";
    return (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
            <p className="flex min-w-0 items-center gap-2 text-copy-13">
                <CloudflareLogo alt="" className="h-auto w-4 shrink-0" />
                {setup.domainName} is on Cloudflare. {adding ? "Add the account that holds it" : "Connect Cloudflare"}{" "}
                and Fastploy adds the records.
            </p>
            <Button size="sm" onClick={Actions.handler(connect)} disabled={connecting}>
                {adding ? "Add Cloudflare account" : "Connect Cloudflare"}
            </Button>
        </div>
    );
}

/** Checks the domain at once; only a live domain is good news, and anything else says what it still waits for. */
export function CheckAgain({
    appId,
    appDomainId,
    hostname,
    onChecked,
}: {
    appId: string;
    appDomainId: string;
    hostname: string;
    onChecked?: (status: string) => void;
}) {
    const check = useApiMutation(domainContracts.checkAppDomain, {
        onSuccess: (result) => {
            if (result.status === "ACTIVE") toast.success(result.message);
            else toast.info(result.message || describeStatus("appDomain", result.status).label);
            onChecked?.(result.status);
        },
    });
    return (
        <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={`Check ${hostname} again`}
            disabled={check.isPending}
            onClick={() => check.mutate({ params: { appId, appDomainId } })}
        >
            <RefreshIcon className="size-3.5" />
        </Button>
    );
}
