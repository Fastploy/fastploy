import { IconX } from "@tabler/icons-react";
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
import WorldMap from "@/web/components/custom/lazy-world-map";
import { SearchInput } from "@/web/components/custom/search-input";
import { UnsavedChangesFooter } from "@/web/components/custom/unsaved-changes-footer";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent } from "@/web/components/ui/card";
import { Checkbox } from "@/web/components/ui/checkbox";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { useSecurityChange } from "./security-queries";
import { BlockingNotices, DbIpCredit } from "./traffic-blocking-parts";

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
        <Card>
            <CardContent className="space-y-6">
                <BlockingNotices view={view} />
                <div className="flex flex-wrap items-center gap-2">
                    <SearchInput
                        aria-label="Find a country"
                        placeholder="Find a country"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        containerClassName="w-full md:w-64"
                    />
                    <RegionShortcuts selected={selected} onChange={setMany} />
                </div>
                {deferredQuery.trim() && <SearchResults query={deferredQuery} selected={selected} onToggle={toggle} />}
                <WorldMap
                    tone={(code) =>
                        selected.has(code) ? "fill-danger/70 hover:fill-danger" : "fill-surface-active hover:fill-muted"
                    }
                    detail={(code) => (selected.has(code) ? "Blocked" : "Click to block")}
                    onSelect={toggle}
                />
                <BlockedChips selected={selected} onUnblock={toggle} />
                {viewerCountry && (
                    <p className="rounded-md bg-warning/12 px-3 py-2 text-copy-13 text-warning">
                        You appear to be in {countryName(viewerCountry)}. Blocking it also blocks you from this
                        Compute's Apps; this dashboard stays reachable.
                    </p>
                )}
                <DbIpCredit month={view.countryDataMonth} />
            </CardContent>
            <UnsavedChangesFooter dirty={dirty} onDiscard={() => setSelected(new Set(view.countries))}>
                <Button onClick={Actions.handler(save)} disabled={saveCountries.pending}>
                    Save countries
                </Button>
            </UnsavedChangesFooter>
        </Card>
    );
}

function BlockedChips({ selected, onUnblock }: { selected: Set<string>; onUnblock: (code: string) => void }) {
    const [showAll, setShowAll] = useState(false);
    const chips = [...selected].sort((a, b) => countryName(a).localeCompare(countryName(b)));
    return (
        <div className="space-y-2">
            <p className="text-label-13 text-foreground">
                {selected.size === 0
                    ? "No country is blocked"
                    : `${selected.size} ${selected.size === 1 ? "country" : "countries"} blocked`}
            </p>
            {selected.size > 0 && (
                <ul className="flex flex-wrap gap-2" aria-label="Blocked countries">
                    {(showAll ? chips : chips.slice(0, CHIPS_SHOWN)).map((code) => (
                        <li
                            key={code}
                            className="flex h-7 items-center gap-2 rounded-chip bg-surface-active pr-1 pl-2 text-label-13 text-foreground"
                        >
                            <CountryFlag code={code} />
                            {countryName(code)}
                            <button
                                type="button"
                                aria-label={`Unblock ${countryName(code)}`}
                                onClick={() => onUnblock(code)}
                                className="flex size-5 items-center justify-center rounded-xs text-muted-foreground transition-colors duration-fast hover:bg-surface-hover hover:text-foreground"
                            >
                                <IconX className="size-3.5" />
                            </button>
                        </li>
                    ))}
                    {chips.length > CHIPS_SHOWN && (
                        <li>
                            <Button variant="ghost" size="sm" onClick={() => setShowAll(!showAll)}>
                                {showAll ? "Show fewer" : `${chips.length - CHIPS_SHOWN} more`}
                            </Button>
                        </li>
                    )}
                </ul>
            )}
        </div>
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
        <fieldset className="flex flex-wrap items-center gap-2">
            <legend className="sr-only">Regions</legend>
            {REGIONS.map((region) => (
                <Button
                    key={region}
                    variant="outline"
                    size="sm"
                    aria-pressed={regionOn(region)}
                    className={cn(regionOn(region) && "bg-surface-active")}
                    onClick={() => onChange(countriesOf(region), !regionOn(region))}
                >
                    {region}
                </Button>
            ))}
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
    if (matches.length === 0) return <p className="text-copy-13 text-muted-foreground">No country matches.</p>;
    return (
        <ul className="grid gap-1 md:grid-cols-2" aria-label="Matching countries">
            {matches.map((code) => (
                <li key={code}>
                    <div className="flex h-9 items-center gap-3 rounded-md px-2 hover:bg-surface-hover">
                        <Checkbox
                            id={`block-country-${code}`}
                            checked={selected.has(code)}
                            onCheckedChange={() => onToggle(code)}
                        />
                        <label
                            htmlFor={`block-country-${code}`}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-copy-14 text-foreground"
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
