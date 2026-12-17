import type { TrafficBlockingView } from "@/shared/model/traffic-blocking.model";
import { CountryFlag } from "@/web/components/custom/country";
import { countryName } from "@/web/components/custom/country.utils";
import WorldMap from "@/web/components/custom/lazy-world-map";
import { MoreRows } from "@/web/components/custom/list-limit";
import { Button } from "@/web/components/ui/button";
import { ACTIVITY_STEPS, activityStep } from "./blocked-activity.utils";
import { SecuritySubHead } from "./security-layout";
import { DbIpCredit, NothingBlockedIllustration } from "./traffic-blocking-parts";

const RANKED = 8;
const numbers = new Intl.NumberFormat("en-US");

/**
 * Where blocked traffic came from: the ranked countries carry the numbers and the blocking, the map beside them is a
 * picture of the same counts that also blocks a country on a click.
 */
export default function BlockedActivity({
    view,
    selected,
    onToggle,
}: {
    view: TrafficBlockingView;
    /** The countries blocked on the page, saved or not yet. */
    selected: Set<string>;
    onToggle: (code: string) => void;
}) {
    const { countries, addressPackets, days } = view.activity;
    const byCountry = new Map(countries.map(({ country, packets }) => [country, packets]));
    const most = countries[0]?.packets ?? 0;
    const total = countries.reduce((sum, { packets }) => sum + packets, addressPackets);

    return (
        <>
            <SecuritySubHead
                first
                title="Blocked traffic"
                count={total > 0 ? `${numbers.format(total)} dropped in ${days} days` : undefined}
                help="Packets the Servers' firewalls drop from blocked countries and addresses, counted at each Server's security report. Requests Cloudflare forwards that Fastploy refuses are not counted here."
            />
            {total === 0 ? (
                <div className="empty cp-blocked-empty">
                    <NothingBlockedIllustration />
                    <h3>Nothing blocked yet</h3>
                    <p>
                        Packets the Servers' firewalls drop from blocked countries and addresses show here, counted at
                        each Server's security report.
                    </p>
                    {/* Countries are still named from DB-IP's data, which its licence asks to credit. */}
                    <DbIpCredit month={view.countryDataMonth} />
                </div>
            ) : (
                <div className="cp-blocked-traffic">
                    <div className="cp-top-col">
                        <div className="cp-top-head">
                            <span>Most dropped</span>
                            <span className="cp-quiet">Block a country here, or click it on the map</span>
                        </div>
                        <div className="cp-top-list">
                            <MoreRows
                                limit={RANKED}
                                noun="countries"
                                rows={countries.map(({ country, packets }) => (
                                    <TopRow
                                        key={country}
                                        country={country}
                                        packets={packets}
                                        most={most}
                                        blocked={selected.has(country)}
                                        onToggle={onToggle}
                                    />
                                ))}
                            />
                            {addressPackets > 0 && (
                                <div className="cp-top-row">
                                    <span />
                                    <span className="cp-nm">Blocked addresses</span>
                                    <span />
                                    <span className="cp-n">{numbers.format(addressPackets)}</span>
                                    <span />
                                </div>
                            )}
                        </div>
                    </div>
                    <div className="cp-map-card">
                        <div className="cp-map-box">
                            <WorldMap
                                tone={(code) =>
                                    selected.has(code)
                                        ? "fill-danger/70 hover:fill-danger"
                                        : (activityStep(byCountry.get(code) ?? 0, most) ?? "fill-surface-active")
                                }
                                detail={(code) =>
                                    `${byCountry.has(code) ? numbers.format(byCountry.get(code) ?? 0) : "None"} dropped · ${selected.has(code) ? "Blocked, click to unblock" : "Click to block"}`
                                }
                                onSelect={onToggle}
                            />
                        </div>
                        <div className="cp-map-foot">
                            <Legend most={most} />
                            <span className="cp-legend-key">
                                <span className="cp-sw blocked" />
                                Blocked
                            </span>
                            <DbIpCredit month={view.countryDataMonth} />
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

function TopRow({
    country,
    packets,
    most,
    blocked,
    onToggle,
}: {
    country: string;
    packets: number;
    most: number;
    blocked: boolean;
    onToggle: (code: string) => void;
}) {
    const name = countryName(country);
    return (
        <div className="cp-top-row">
            <CountryFlag code={country} />
            <span className="cp-nm">{name}</span>
            <span className="cp-bar" aria-hidden="true">
                <span style={{ width: `${Math.max(2, (packets / most) * 100)}%` }} />
            </span>
            <span className="cp-n">{numbers.format(packets)}</span>
            <span className="cp-tg">
                {blocked && <span className="cp-blocked">Blocked</span>}
                <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${blocked ? "Unblock" : "Block"} ${name}`}
                    onClick={() => onToggle(country)}
                >
                    {blocked ? "Unblock" : "Block"}
                </Button>
            </span>
        </div>
    );
}

function Legend({ most }: { most: number }) {
    return (
        <span className="cp-legend-scale" aria-hidden="true">
            <span>1</span>
            <svg viewBox="0 0 100 8" className="cp-lg-bar" aria-hidden="true">
                {ACTIVITY_STEPS.map((step, index) => (
                    <rect key={step} x={index * 20} width={18} height={8} rx={2} className={step} />
                ))}
            </svg>
            <span>{numbers.format(most)}</span>
        </span>
    );
}
