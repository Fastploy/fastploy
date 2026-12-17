import { type ReactNode, useState } from "react";
import type { BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import { SearchInput } from "@/web/components/custom/search-input";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Sheet } from "@/web/components/ui/sheet";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { BuiltInGroup, DomainGroup } from "./domain-group";
import { BuiltInDomainSheet, DomainSheet } from "./domain-sheet";
import type { CloudflareOffer } from "./domain-status.utils";
import {
    ALL_COMPUTES,
    type CertificateAlert,
    type DomainsFilter,
    filterEntries,
    type Place,
    wantsFilters,
} from "./domains-view.utils";

type Compute = { id: string; name: string };

/** The open domain lives in `?domain=`, so a link or a newly added domain opens its sheet. */
const DOMAIN_PARAM = "domain";

const NO_PLACES: ReadonlyMap<string, Place> = new Map();
const NO_ALERTS: ReadonlyMap<string, CertificateAlert[]> = new Map();
const NONE: CertificateAlert[] = [];

/**
 * The Organization's Domains, each with its App domains, then each Compute's built-in domain with its generated
 * ones. Many of them bring a search and a Compute filter, and fold each domain's App domains after the first few.
 */
export function DomainsList({
    domains,
    builtIn = [],
    computes,
    offerCloudflare,
    places = NO_PLACES,
    alerts = NO_ALERTS,
}: {
    domains: DomainRow[];
    builtIn?: BuiltInDomainRow[];
    computes: Compute[];
    /**
     * How a domain at another DNS provider can have Fastploy write its records: connect Cloudflare, or add the
     * Cloudflare account that holds it beside those connected. Nothing on a platform without Cloudflare.
     */
    offerCloudflare?: CloudflareOffer | null;
    /** Each Environment's Project, name and Compute, by its ID. */
    places?: ReadonlyMap<string, Place>;
    /** The open certificate Alerts, by the domain they link to. */
    alerts?: ReadonlyMap<string, CertificateAlert[]>;
}) {
    const selection = useSelection();
    const [filter, setFilter] = useState<DomainsFilter>({ search: "", computeId: ALL_COMPUTES });
    const computeName = (id: string | null) => computes.find((compute) => compute.id === id)?.name;
    const filters = domains.length > 0 && wantsFilters(domains, builtIn);
    const shownDomains = filters ? filterEntries(domains, filter, places, computeOf) : domains;
    const shownBuiltIn = filters ? filterEntries(builtIn, filter, places, computeOf) : builtIn;
    // A search shows every match; folding them would hide what was asked for.
    const shared = { places, computeName, fold: filters && !filter.search.trim() };
    return (
        <>
            {filters && <DomainsTools filter={filter} onChange={setFilter} computes={computes} />}
            {domains.length === 0 && <NoDomains />}
            {domains.length > 0 && shownDomains.length + shownBuiltIn.length === 0 && (
                <p className="list-group dom-none">No Domain or App domain matches.</p>
            )}
            {shownDomains.length > 0 && (
                <ul className="dom-list" aria-label="Domains">
                    {shownDomains.map((item) => (
                        <DomainGroup
                            key={item.id}
                            domain={item}
                            alerts={alerts.get(item.id) ?? NONE}
                            onOpen={() => selection.open(item.id)}
                            {...shared}
                        />
                    ))}
                </ul>
            )}
            {shownBuiltIn.length > 0 && (
                <BuiltInSection>
                    {shownBuiltIn.map((item) => (
                        <BuiltInGroup
                            key={item.name}
                            domain={item}
                            alerts={alerts.get(item.name) ?? NONE}
                            onOpen={() => selection.open(item.name)}
                            {...shared}
                        />
                    ))}
                </BuiltInSection>
            )}
            <DomainSheets
                selection={selection}
                domains={domains}
                builtIn={builtIn}
                computes={computes}
                offerCloudflare={offerCloudflare}
                places={places}
            />
        </>
    );
}

const computeOf = ({ computeId }: { computeId: string | null }) => computeId;

/** The open domain's sheet: a Domain in full, or a built-in domain's generated ones. */
function DomainSheets({
    selection,
    domains,
    builtIn,
    computes,
    offerCloudflare,
    places,
}: {
    selection: ReturnType<typeof useSelection>;
    domains: DomainRow[];
    builtIn: BuiltInDomainRow[];
    computes: Compute[];
    offerCloudflare?: CloudflareOffer | null;
    places: ReadonlyMap<string, Place>;
}) {
    const domain = domains.find(({ id }) => id === selection.id);
    const builtInDomain = builtIn.find(({ name }) => name === selection.id);
    return (
        <Sheet open={selection.isOpen && Boolean(domain ?? builtInDomain)} onOpenChange={selection.setOpen}>
            {domain && (
                <DomainSheet domain={domain} computes={computes} offerCloudflare={offerCloudflare} places={places} />
            )}
            {builtInDomain && (
                <BuiltInDomainSheet
                    domain={builtInDomain}
                    computeName={computes.find(({ id }) => id === builtInDomain.computeId)?.name}
                    places={places}
                />
            )}
        </Sheet>
    );
}

/** Search by domain or App, and the Compute filter when there is more than one Compute. */
function DomainsTools({
    filter,
    onChange,
    computes,
}: {
    filter: DomainsFilter;
    onChange: (filter: DomainsFilter) => void;
    computes: Compute[];
}) {
    return (
        <div className="toolbar dom-tools">
            <SearchInput
                aria-label="Search domains"
                placeholder="Domain or App"
                value={filter.search}
                onChange={(event) => onChange({ ...filter, search: event.target.value })}
                containerClassName="dom-search w-65"
            />
            {computes.length > 1 && (
                <FilterPicker
                    label="Compute"
                    value={filter.computeId}
                    onChange={(computeId) => onChange({ ...filter, computeId })}
                    choices={[
                        { value: ALL_COMPUTES, label: "All" },
                        ...computes.map(({ id, name }) => ({ value: id, label: name })),
                    ]}
                />
            )}
        </div>
    );
}

function BuiltInSection({ children }: { children: ReactNode }) {
    return (
        <section className="section">
            <div className="section-head">
                <h2>Built in</h2>
                <HelpHint label="About built-in domains">
                    Each Compute's built-in domain. Every web App gets a generated domain one label below it. It needs
                    no DNS and is live over HTTPS as soon as the App runs.
                </HelpHint>
            </div>
            <ul className="dom-list" aria-label="Built-in domains">
                {children}
            </ul>
        </section>
    );
}

/** The design's drawing of a domain reaching an App, dashed until its records are in place. */
function NoDomains() {
    return (
        <div className="empty">
            <svg
                className="art"
                width="200"
                height="88"
                viewBox="0 0 200 88"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
            >
                <circle cx="40" cy="44" r="24" />
                <path d="M16 44h48M40 20c-8 7-8 41 0 48M40 20c8 7 8 41 0 48" />
                <path d="M74 44h46" className="dom-art-link" strokeDasharray="3 4" />
                <path d="M116 39l6 5-6 5" className="dom-art-link" />
                <rect x="130" y="24" width="56" height="40" rx="9" />
                <path d="M142 38h20M142 48h32" />
            </svg>
            <p className="empty-title">No Domains yet</p>
            <p>Add a domain you own once; then any App can use a name below it.</p>
        </div>
    );
}

/**
 * Which domain's sheet is open. The sheet keeps its domain while it slides away, and follows `?domain=` when
 * something else sets it, such as the add dialog.
 */
function useSelection() {
    const param = useSearchParams().get(DOMAIN_PARAM);
    const [id, setId] = useState(param);
    const [isOpen, setIsOpen] = useState(Boolean(param));
    const [seenParam, setSeenParam] = useState(param);
    if (param !== seenParam) {
        setSeenParam(param);
        if (param) {
            setId(param);
            setIsOpen(true);
        }
    }
    const writeParam = (value: string | null) =>
        window.history.replaceState(
            null,
            "",
            value ? `?${new URLSearchParams({ [DOMAIN_PARAM]: value })}` : window.location.pathname,
        );
    return {
        id,
        isOpen,
        open: (value: string) => {
            setId(value);
            setIsOpen(true);
            writeParam(value);
        },
        setOpen: (open: boolean) => {
            setIsOpen(open);
            if (!open) writeParam(null);
        },
    };
}
