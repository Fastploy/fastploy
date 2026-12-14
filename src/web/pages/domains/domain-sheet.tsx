import { IconChevronRight as ChevronIcon, IconRefresh as RefreshIcon } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import type { AppDomainRow, BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import { domainContracts } from "@/shared/contracts/app/domains";
import { appDomainStatusZodModel, cloudflareSslMessage } from "@/shared/model/app-domain.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { LearnMore } from "@/web/components/custom/learn-more";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/web/components/ui/sheet";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { ComputeTarget, DnsRecords } from "./dns-records";
import { CLOUDFLARE_REFUSED_MESSAGE, DomainStateBadge, ProviderMark, ReconnectCloudflareLink } from "./domain-status";
import { type CloudflareOffer, domainState } from "./domain-status.utils";

/** One domain in full: its Compute, App domains and DNS records, and what to do about them. */
export function DomainSheet({
    domain,
    computes,
    offerCloudflare,
}: {
    domain: DomainRow;
    computes: { id: string; name: string }[];
    offerCloudflare?: CloudflareOffer | null;
}) {
    const connected = domainState(domain) === "CONNECTED";
    const sslMode = insecureSslMode(domain);
    return (
        <SheetContent size="lg" aria-describedby={undefined}>
            <SheetHeader
                leading={<ProviderMark domain={domain} />}
                actions={!connected && <CheckDnsButton domain={domain} />}
            >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <SheetTitle className="min-w-0 break-all">{domain.name}</SheetTitle>
                    <DomainStateBadge domain={domain} />
                </div>
            </SheetHeader>
            <SheetBody className="space-y-6">
                {sslMode && (
                    <Alert variant="warning">
                        <AlertDescription>
                            {cloudflareSslMessage(sslMode)} <LearnMore href="/docs/domains" />
                        </AlertDescription>
                    </Alert>
                )}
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
                <Section title="Compute">
                    <ComputeTarget domainId={domain.id} computeId={domain.computeId} computes={computes} />
                </Section>
                <Section title="App domains">
                    <AppDomainList
                        appDomains={domain.appDomains}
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
export function BuiltInDomainSheet({ domain, computeName }: { domain: BuiltInDomainRow; computeName?: string }) {
    return (
        <SheetContent size="lg" aria-describedby={undefined}>
            <SheetHeader>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <SheetTitle className="min-w-0 break-all">{domain.name}</SheetTitle>
                    <StatusBadge>Built in</StatusBadge>
                </div>
            </SheetHeader>
            <SheetBody className="space-y-6">
                <Section title="Compute">
                    <p className="text-copy-13">{computeName}</p>
                </Section>
                <Section title="App domains">
                    <AppDomainList appDomains={domain.appDomains} />
                </Section>
            </SheetBody>
        </SheetContent>
    );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
    return (
        <section className="flex flex-col gap-3">
            <h3 className="flex items-center gap-2 text-heading-14">
                {title}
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
    waitsOnDomainShown = false,
    hiddenMessage,
}: {
    appDomains: AppDomainRow[];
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
        <ListRowGroup>
            {appDomains.map((appDomain) => {
                const status = appDomainStatusZodModel.parse(appDomain.status);
                const message =
                    status === "ERROR" && appDomain.statusMessage !== hiddenMessage && appDomain.statusMessage;
                return (
                    <ListRow key={appDomain.id} className="flex-wrap justify-between">
                        <span className="min-w-0">
                            <span className="block truncate font-mono text-copy-13" title={appDomain.address}>
                                {appDomain.address}
                            </span>
                            <Link
                                href={appPath({
                                    ...appDomain.app,
                                    appId: appDomain.app.id,
                                    tab: "settings",
                                    section: "networking",
                                })}
                                className="block truncate text-copy-13 text-muted-foreground hover:underline"
                                title={appDomain.app.name}
                            >
                                {appDomain.app.name}
                            </Link>
                        </span>
                        {!(status === "PENDING_VERIFICATION" && waitsOnDomainShown) && (
                            <StatusBadge object="appDomain" status={status} />
                        )}
                        {message && <span className="w-full text-copy-13 text-muted-foreground">{message}</span>}
                    </ListRow>
                );
            })}
        </ListRowGroup>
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
    const verify = useApiMutation(domainContracts.verifyDomain, {
        onSuccess: (result) => {
            if (result.status === "VERIFIED") toast.success(`${result.name} verified`);
            else toast.info(result.statusMessage ?? "Certificate record not found yet");
        },
    });
    const checking = verify.isPending;
    return (
        <Button
            size="sm"
            variant="outline"
            onClick={() => verify.mutate({ params: { domainId: domain.id } })}
            disabled={checking}
        >
            <RefreshIcon /> {checking ? "Checking…" : "Check DNS"}
        </Button>
    );
}

function DeleteDomainButton({ domain }: { domain: DomainRow }) {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const remove = useApiMutation(domainContracts.removeDomain, { onSuccess: () => toast.success("Domain deleted") });
    const confirmRemove = async () => {
        const confirmed = await openConfirmDialog({
            title: `Delete ${domain.name}?`,
            description: domain.cloudflare
                ? "Fastploy stops serving and renewing HTTPS for it, and removes its records in Cloudflare."
                : "Fastploy stops serving and renewing HTTPS for it. Remove its DNS records at your provider.",
            okButton: "Delete domain",
            destructive: true,
        });
        if (confirmed) remove.mutate({ params: { domainId: domain.id } });
    };
    return (
        <Button variant="destructive" onClick={Actions.handler(confirmRemove)}>
            Delete domain
        </Button>
    );
}
