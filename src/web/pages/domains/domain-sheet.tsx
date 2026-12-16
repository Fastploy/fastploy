import {
    IconChevronRight as ChevronIcon,
    IconRefresh as RefreshIcon,
    IconTrash as TrashIcon,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { AppDomainRow, BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import { appDomainStatusZodModel, cloudflareSslMessage } from "@/shared/model/app-domain.model";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { LearnMore } from "@/web/components/custom/learn-more";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/web/components/ui/sheet";
import { Actions } from "@/web/lib/utils/actions.utils";
import { AppTarget } from "./app-domain-row";
import { CloudflareSslAlert } from "./cloudflare-ssl-alert";
import { DnsRecords, EverySubdomain } from "./dns-records";
import { useCheckDns, useDeleteDomain } from "./domain-actions";
import {
    AppDomainStatus,
    CLOUDFLARE_REFUSED_MESSAGE,
    DomainStateBadge,
    ProviderMark,
    ReconnectCloudflareLink,
} from "./domain-status";
import { type CloudflareOffer, domainState } from "./domain-status.utils";
import type { Place } from "./domains-view.utils";

/** One domain in full: whether it serves every subdomain, its App domains and DNS records, and what to do about them. */
export function DomainSheet({
    domain,
    computes,
    offerCloudflare,
    places,
}: {
    domain: DomainRow;
    computes: { id: string; name: string }[];
    offerCloudflare?: CloudflareOffer | null;
    places: ReadonlyMap<string, Place>;
}) {
    const state = domainState(domain);
    const connected = state === "CONNECTED";
    const sslMode = insecureSslMode(domain);
    return (
        <SheetContent size="md" className="domains" aria-describedby={undefined}>
            <SheetHeader
                leading={<ProviderMark domain={domain} />}
                actions={!connected && state !== "CLOUDFLARE_REFUSED" && <CheckDnsButton domain={domain} />}
            >
                <SheetTitle className="dom-title">{domain.name}</SheetTitle>
                <div className="dom-title-status">
                    <DomainStateBadge domain={domain} />
                </div>
            </SheetHeader>
            <SheetBody className="space-y-6">
                {sslMode && <CloudflareSslAlert domain={domain} mode={sslMode} />}
                {domain.cloudflare?.refused && (
                    <Alert variant="warning">
                        <AlertDescription>
                            {CLOUDFLARE_REFUSED_MESSAGE} <ReconnectCloudflareLink className="text-foreground" />
                        </AlertDescription>
                    </Alert>
                )}
                {domain.statusMessage && <StatusMessage message={domain.statusMessage} />}
                {domain.dnsError && domain.dnsError !== domain.statusMessage && (
                    <p className="text-copy-13 text-warning">{domain.dnsError}</p>
                )}
                <Section title="Subdomains">
                    <EverySubdomain domain={domain} computes={computes} />
                </Section>
                <Section title="App domains" count={domain.appDomains.length}>
                    <AppDomainList
                        appDomains={domain.appDomains}
                        places={places}
                        waitsOnDomainShown
                        hiddenMessage={sslMode ? cloudflareSslMessage(sslMode) : undefined}
                    />
                </Section>
                {connected || domain.cloudflare ? (
                    <FoldedRecords domain={domain} />
                ) : (
                    <Section
                        title="DNS records"
                        hint="Public DNS can take a few minutes, sometimes an hour, to show a new record. Fastploy checks every minute."
                    >
                        <p className="text-copy-13 text-muted-foreground">
                            Add these records at your DNS provider. <LearnMore href="/docs/domains" />
                        </p>
                        <DnsRecords domainName={domain.name} records={domain.records} />
                        {offerCloudflare && (
                            <p className="text-copy-13 text-muted-foreground">
                                {offerCloudflare === "connect" ? "On Cloudflare?" : "In another Cloudflare account?"}{" "}
                                <Link href="/settings/integrations" className="text-foreground hover:underline">
                                    {offerCloudflare === "connect" ? "Connect Cloudflare" : "Add the account"}
                                </Link>{" "}
                                to add them for you.
                            </p>
                        )}
                    </Section>
                )}
            </SheetBody>
            <SheetFooter className="md:justify-start">
                <DeleteDomainButton domain={domain} />
            </SheetFooter>
        </SheetContent>
    );
}

/** A Compute's built-in domain: its App domains only, since Fastploy runs its DNS and certificates. */
export function BuiltInDomainSheet({
    domain,
    computeName,
    places,
}: {
    domain: BuiltInDomainRow;
    computeName?: string;
    places: ReadonlyMap<string, Place>;
}) {
    return (
        <SheetContent size="md" className="domains" aria-describedby={undefined}>
            <SheetHeader leading={<FastployLogo className="size-4 shrink-0" />}>
                <SheetTitle className="dom-title">{domain.name}</SheetTitle>
                <div className="dom-title-status">
                    <span className="chip">Built in</span>
                </div>
            </SheetHeader>
            <SheetBody className="space-y-6">
                <Section title="Compute">
                    <p className="text-copy-13">{computeName}</p>
                </Section>
                <Section title="App domains" count={domain.appDomains.length}>
                    <AppDomainList appDomains={domain.appDomains} places={places} />
                </Section>
            </SheetBody>
        </SheetContent>
    );
}

function Section({
    title,
    hint,
    count,
    children,
}: {
    title: string;
    hint?: string;
    count?: number;
    children: ReactNode;
}) {
    return (
        <section className="flex flex-col gap-3">
            <h3 className="flex items-center gap-2 text-heading-14">
                {title}
                {count !== undefined && (
                    <span className="font-normal text-copy-13 text-ink-3 tabular-nums">{count}</span>
                )}
                {hint && <HelpHint>{hint}</HelpHint>}
            </h3>
            {children}
        </section>
    );
}

/** Off and Flexible send traffic from Cloudflare to the Compute without HTTPS, which the Compute refuses. */
function insecureSslMode(domain: DomainRow) {
    const mode = domain.cloudflare?.proxied ? domain.cloudflare.sslMode : null;
    return mode === "off" || mode === "flexible" ? mode : undefined;
}

/** A status line; Cloudflare's own words after its first line fold into Technical details. */
function StatusMessage({ message }: { message: string }) {
    const [summary, ...details] = message.split("\n");
    return (
        <div className="space-y-1 text-copy-13 text-muted-foreground">
            <p>{summary}</p>
            {details.length > 0 && <TechnicalDetails>{details.join("\n")}</TechnicalDetails>}
        </div>
    );
}

/**
 * The domain's App domains, each with its App and status. One that waits on its domain is in the state the
 * sheet's header already shows, so its row shows no badge of its own; only a row whose state differs has one.
 * Problems the sheet already names once are not repeated per row either.
 */
function AppDomainList({
    appDomains,
    places,
    waitsOnDomainShown = false,
    hiddenMessage,
}: {
    appDomains: AppDomainRow[];
    places: ReadonlyMap<string, Place>;
    /** The header shows the domain's state, which an App domain waiting on it shares. */
    waitsOnDomainShown?: boolean;
    hiddenMessage?: string;
}) {
    if (appDomains.length === 0) {
        return (
            <p className="text-copy-13 text-muted-foreground">
                No App domains yet. Add one from an App's Networking settings.
            </p>
        );
    }
    return (
        <div className="list-group">
            {appDomains.map((appDomain) => {
                const status = appDomainStatusZodModel.parse(appDomain.status);
                const message =
                    status === "ERROR" && appDomain.statusMessage !== hiddenMessage && appDomain.statusMessage;
                return (
                    <div key={appDomain.id} className="dom-dad">
                        <span className="truncate font-mono" title={appDomain.address}>
                            {appDomain.address}
                        </span>
                        <AppTarget app={appDomain.app} place={places.get(appDomain.app.environmentId)} />
                        <span className="dom-st">
                            {!(status === "PENDING_VERIFICATION" && waitsOnDomainShown) && (
                                <AppDomainStatus status={status} />
                            )}
                        </span>
                        {message && <p className="dom-why">{message}</p>}
                    </div>
                );
            })}
        </div>
    );
}

/** Records in place, or ones Fastploy writes itself, are reference rather than a task, so they fold away. */
function FoldedRecords({ domain }: { domain: DomainRow }) {
    return (
        <details className="group">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-sm text-heading-14 outline-none transition-colors duration-fast focus-visible:focus-ring [&::-webkit-details-marker]:hidden">
                <ChevronIcon
                    className="size-4 text-muted-foreground transition-transform duration-fast group-open:rotate-90"
                    aria-hidden
                />
                DNS records
                <span className="text-copy-13 text-tertiary">
                    {domain.cloudflare ? "Through Cloudflare" : `${domain.records.length} found`}
                </span>
            </summary>
            <div className="pt-3">
                <DnsRecords domainName={domain.name} records={domain.records} />
            </div>
        </details>
    );
}

function CheckDnsButton({ domain }: { domain: DomainRow }) {
    const { checking, check } = useCheckDns(domain);
    return (
        <Button size="sm" variant="outline" onClick={check} disabled={checking}>
            <RefreshIcon /> {checking ? "Checking…" : "Check DNS"}
        </Button>
    );
}

function DeleteDomainButton({ domain }: { domain: DomainRow }) {
    const remove = useDeleteDomain(domain);
    return (
        <Button variant="destructive" onClick={Actions.handler(remove)}>
            <TrashIcon /> Delete domain
        </Button>
    );
}
