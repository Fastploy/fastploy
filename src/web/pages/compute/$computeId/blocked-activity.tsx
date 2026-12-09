import type { TrafficBlockingView } from "@/shared/model/traffic-blocking.model";
import { CountryFlag } from "@/web/components/custom/country";
import { countryName } from "@/web/components/custom/country.utils";
import WorldMap from "@/web/components/custom/lazy-world-map";
import { Card, CardContent } from "@/web/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { ACTIVITY_STEPS, activityStep } from "./blocked-activity.utils";
import { DbIpCredit, NothingBlockedIllustration } from "./traffic-blocking-parts";

const RANKED = 8;
const numbers = new Intl.NumberFormat("en-US");

export default function BlockedActivity({ view }: { view: TrafficBlockingView }) {
    const { countries, addressPackets, days } = view.activity;
    const byCountry = new Map(countries.map(({ country, packets }) => [country, packets]));
    const most = countries[0]?.packets ?? 0;
    const total = countries.reduce((sum, { packets }) => sum + packets, addressPackets);

    if (total === 0) {
        return (
            <Card>
                <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
                    <NothingBlockedIllustration />
                    <p className="text-heading-14 text-foreground">Nothing blocked yet</p>
                    <p className="max-w-md text-copy-13 text-muted-foreground">
                        Packets the Servers' firewalls drop from blocked countries and addresses show here, counted at
                        each Server's security report.
                    </p>
                </CardContent>
            </Card>
        );
    }

    return (
        <Card>
            <CardContent className="space-y-6">
                <p className="text-copy-13 text-muted-foreground">
                    <span className="text-heading-20 text-foreground tabular-nums">{numbers.format(total)}</span>{" "}
                    packets dropped by the firewalls in the last {days} days. Requests Cloudflare forwards that Fastploy
                    refuses are not counted here.
                </p>
                <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_16rem]">
                    <div className="space-y-2">
                        <WorldMap
                            tone={(code) => activityStep(byCountry.get(code) ?? 0, most) ?? "fill-surface-active"}
                            detail={(code) =>
                                byCountry.has(code) ? numbers.format(byCountry.get(code) ?? 0) : "None blocked"
                            }
                        />
                        <Legend most={most} />
                    </div>
                    <RankedList countries={countries.slice(0, RANKED)} most={most} addressPackets={addressPackets} />
                </div>
                <details className="group">
                    <summary className="cursor-pointer text-label-13 text-muted-foreground hover:text-foreground">
                        Show as a table
                    </summary>
                    <Table className="mt-3">
                        <TableHeader>
                            <TableRow>
                                <TableHead>Source</TableHead>
                                <TableHead className="text-right">Packets</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {countries.map(({ country, packets }) => (
                                <TableRow key={country}>
                                    <TableCell>{countryName(country)}</TableCell>
                                    <TableCell className="text-right tabular-nums">{numbers.format(packets)}</TableCell>
                                </TableRow>
                            ))}
                            {addressPackets > 0 && (
                                <TableRow>
                                    <TableCell>Blocked addresses</TableCell>
                                    <TableCell className="text-right tabular-nums">
                                        {numbers.format(addressPackets)}
                                    </TableCell>
                                </TableRow>
                            )}
                        </TableBody>
                    </Table>
                </details>
                <DbIpCredit month={view.countryDataMonth} />
            </CardContent>
        </Card>
    );
}

function Legend({ most }: { most: number }) {
    return (
        <div className="flex items-center gap-2 text-label-12 text-muted-foreground" aria-hidden="true">
            <span>Fewer</span>
            <svg viewBox="0 0 100 8" className="h-2 w-28" aria-hidden="true">
                {ACTIVITY_STEPS.map((step, index) => (
                    <rect key={step} x={index * 20} width={18} height={8} rx={2} className={step} />
                ))}
            </svg>
            <span className="tabular-nums">{numbers.format(most)} packets</span>
        </div>
    );
}

function RankedList({
    countries,
    most,
    addressPackets,
}: {
    countries: TrafficBlockingView["activity"]["countries"];
    most: number;
    addressPackets: number;
}) {
    return (
        <ol className="space-y-3" aria-label="Most blocked countries">
            {countries.map(({ country, packets }) => (
                <li key={country} className="space-y-1">
                    <span className="flex items-center gap-2 text-copy-13">
                        <CountryFlag code={country} />
                        <span className="min-w-0 flex-1 truncate text-foreground">{countryName(country)}</span>
                        <span className="text-muted-foreground tabular-nums">{numbers.format(packets)}</span>
                    </span>
                    <span className="block h-1 rounded-full bg-surface-active">
                        <span
                            className="block h-1 rounded-full bg-info"
                            style={{ width: `${Math.max(2, (packets / most) * 100)}%` }}
                        />
                    </span>
                </li>
            ))}
            {addressPackets > 0 && (
                <li className="flex items-center gap-2 border-t pt-3 text-copy-13">
                    <span className="min-w-0 flex-1 text-foreground">Blocked addresses</span>
                    <span className="text-muted-foreground tabular-nums">{numbers.format(addressPackets)}</span>
                </li>
            )}
        </ol>
    );
}
