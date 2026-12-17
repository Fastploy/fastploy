import { IconAlertTriangleFilled, IconSelector, IconWorldFilled, IconX } from "@tabler/icons-react";
import { useDeferredValue, useState } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import type { TrafficBlockingView } from "@/shared/model/traffic-blocking.model";
import { CountryFlag } from "@/web/components/custom/country";
import {
    ALL_COUNTRIES,
    type CountryRegion,
    countriesOf,
    countryName,
    REGIONS,
} from "@/web/components/custom/country.utils";
import { SearchInput } from "@/web/components/custom/search-input";
import { UnsavedChangesFooter } from "@/web/components/custom/unsaved-changes-footer";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import BlockedActivity from "./blocked-activity";
import { SecuritySubHead } from "./security-layout";
import { useSecurityChange } from "./security-queries";

const SEARCH_RESULTS = 8;
const CHIPS_SHOWN = 30;

export default function CountryBlocking({ computeId, view }: { computeId: string; view: TrafficBlockingView }) {
    const [selected, setSelected] = useState(() => new Set(view.countries));
    const [query, setQuery] = useState("");
    const saveCountries = useSecurityChange(securityContracts.saveBlockedCountries);
    const deferredQuery = useDeferredValue(query);
    const dirty = selected.size !== view.countries.length || view.countries.some((code) => !selected.has(code));

    const toggle = (code: string) =>
        setSelected((current) => {
            const next = new Set(current);
            if (!next.delete(code)) next.add(code);
            return next;
        });
    const setMany = (codes: readonly string[], on: boolean) =>
        setSelected((current) => {
            const next = new Set(current);
            for (const code of codes) {
                if (on) next.add(code);
                else next.delete(code);
            }
            return next;
        });
    const save = () =>
        saveCountries.run(
            { params: { computeId }, body: { countries: [...selected] } },
            selected.size ? "Blocked countries saved" : "Countries unblocked",
        );

    const viewerCountry = view.viewer.country && selected.has(view.viewer.country) ? view.viewer.country : null;

    return (
        <>
            <BlockedActivity view={view} selected={selected} onToggle={toggle} />
            <SecuritySubHead
                title="Blocked countries"
                count={selected.size || undefined}
                help="Visitors from these countries reach no website, database or exposed port on any Server."
                actions={
                    <CountryPicker
                        query={query}
                        onQuery={setQuery}
                        deferredQuery={deferredQuery}
                        selected={selected}
                        onToggle={toggle}
                        onChange={setMany}
                    />
                }
            />
            <BlockedChips selected={selected} onUnblock={toggle} />
            {viewerCountry && (
                <p className="cp-warn-line">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    You appear to be in {countryName(viewerCountry)}. Blocking it also blocks you from this Compute's
                    Apps; this dashboard stays reachable.
                </p>
            )}
            <UnsavedChangesFooter dirty={dirty} onDiscard={() => setSelected(new Set(view.countries))}>
                <Button onClick={Actions.handler(save)} disabled={saveCountries.pending}>
                    Save countries
                </Button>
            </UnsavedChangesFooter>
        </>
    );
}

/** Finds countries by name, or blocks a whole region at once. */
function CountryPicker({
    query,
    onQuery,
    deferredQuery,
    selected,
    onToggle,
    onChange,
}: {
    query: string;
    onQuery: (query: string) => void;
    deferredQuery: string;
    selected: Set<string>;
    onToggle: (code: string) => void;
    onChange: (codes: readonly string[], on: boolean) => void;
}) {
    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button size="sm" variant="outline">
                    <IconWorldFilled />
                    <span className="cp-hide-sm">Block countries or regions</span>
                    <span className="cp-show-sm">Block</span>
                    <IconSelector />
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end">
                <div className="compute cp-cc-menu">
                    <SearchInput
                        aria-label="Find a country"
                        placeholder="Find a country"
                        value={query}
                        onChange={(event) => onQuery(event.target.value)}
                    />
                    <RegionShortcuts selected={selected} onChange={onChange} />
                    {deferredQuery.trim() && (
                        <SearchResults query={deferredQuery} selected={selected} onToggle={onToggle} />
                    )}
                </div>
            </PopoverContent>
        </Popover>
    );
}

function BlockedChips({ selected, onUnblock }: { selected: Set<string>; onUnblock: (code: string) => void }) {
    const [showAll, setShowAll] = useState(false);
    const chips = [...selected].sort((a, b) => countryName(a).localeCompare(countryName(b)));
    if (selected.size === 0) return <p className="cp-cc-empty">No country is blocked</p>;
    return (
        <ul className="cp-cc-chips" aria-label="Blocked countries">
            {(showAll ? chips : chips.slice(0, CHIPS_SHOWN)).map((code) => (
                <li key={code} className="chip cp-cc-chip">
                    <CountryFlag code={code} />
                    {countryName(code)}
                    <button
                        type="button"
                        className="cp-x"
                        aria-label={`Unblock ${countryName(code)}`}
                        onClick={() => onUnblock(code)}
                    >
                        <IconX aria-hidden="true" />
                    </button>
                </li>
            ))}
            {chips.length > CHIPS_SHOWN && (
                <li>
                    <button type="button" className="chip chip-more" onClick={() => setShowAll(!showAll)}>
                        {showAll ? "Show fewer" : `${chips.length - CHIPS_SHOWN} more`}
                    </button>
                </li>
            )}
        </ul>
    );
}

function RegionShortcuts({
    selected,
    onChange,
}: {
    selected: Set<string>;
    onChange: (codes: readonly string[], on: boolean) => void;
}) {
    const regionOn = (region: CountryRegion) => countriesOf(region).every((code) => selected.has(code));
    return (
        <fieldset className="cp-region-jump">
            <legend className="sr-only">Regions</legend>
            {REGIONS.map((region) => {
                const codes = countriesOf(region);
                const blocked = codes.filter((code) => selected.has(code)).length;
                return (
                    <button
                        key={region}
                        type="button"
                        aria-pressed={regionOn(region)}
                        className={cn(regionOn(region) ? "all" : blocked > 0 && "some")}
                        onClick={() => onChange(codes, !regionOn(region))}
                    >
                        {region}
                        <span>
                            {blocked}/{codes.length}
                        </span>
                    </button>
                );
            })}
            <Button variant="ghost" size="sm" onClick={() => onChange(ALL_COUNTRIES, true)}>
                Select all
            </Button>
            <Button
                variant="ghost"
                size="sm"
                disabled={selected.size === 0}
                onClick={() => onChange(ALL_COUNTRIES, false)}
            >
                Clear
            </Button>
        </fieldset>
    );
}

function SearchResults({
    query,
    selected,
    onToggle,
}: {
    query: string;
    selected: Set<string>;
    onToggle: (code: string) => void;
}) {
    const needle = query.trim().toLowerCase();
    const matches = ALL_COUNTRIES.filter(
        (code) => countryName(code).toLowerCase().includes(needle) || code.toLowerCase() === needle,
    ).slice(0, SEARCH_RESULTS);
    if (matches.length === 0) return <p className="cp-cc-empty">No country matches.</p>;
    return (
        <ul className="cp-cc-results" aria-label="Matching countries">
            {matches.map((code) => (
                <li key={code}>
                    <div className="menu-item">
                        <Checkbox
                            id={`block-country-${code}`}
                            checked={selected.has(code)}
                            onCheckedChange={() => onToggle(code)}
                        />
                        <label
                            htmlFor={`block-country-${code}`}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2"
                        >
                            <CountryFlag code={code} />
                            {countryName(code)}
                        </label>
                    </div>
                </li>
            ))}
        </ul>
    );
}
