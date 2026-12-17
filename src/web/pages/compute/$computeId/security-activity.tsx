import {
    IconBanFilled,
    IconFlameFilled,
    IconHistory,
    IconKeyFilled,
    IconLockFilled,
    IconTerminal2Filled,
    type TablerIcon,
} from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import { securityContracts } from "@/shared/contracts/app/security";
import { MoreRows } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { useApiQuery } from "@/web/lib/api/use-api";
import { Loaded } from "./security-queries";

const EVENTS_SHOWN = 6;

/** The mark of an activity's kind, read from its action name such as `security.firewall.add`. */
const glyphs: [string, TablerIcon][] = [
    ["firewall", IconFlameFilled],
    ["lockdown", IconLockFilled],
    ["terminal", IconTerminal2Filled],
    ["key", IconKeyFilled],
    ["sign", IconKeyFilled],
    ["block", IconBanFilled],
    ["countr", IconBanFilled],
];

/** The Compute's Security activity history, newest first: what changed, on which Server, by whom. */
export default function SecurityActivity({ computeId }: { computeId: string }) {
    const query = useApiQuery(securityContracts.listComputeSecurityActivity, { params: { computeId } });
    return <Loaded query={query}>{(activity) => <ActivityList activity={activity} />}</Loaded>;
}

function ActivityList({ activity }: { activity: OutputOf<typeof securityContracts.listComputeSecurityActivity> }) {
    if (activity.length === 0) {
        return (
            <div className="list-group">
                <p className="cp-empty-line">No security activity yet. Changes and sign-ins are kept for a year.</p>
            </div>
        );
    }
    return (
        <div className="cp-timeline">
            <MoreRows
                limit={EVENTS_SHOWN}
                noun="events"
                rows={activity.map((entry) => {
                    const Glyph =
                        glyphs.find(([word]) => entry.action.toLowerCase().includes(word))?.[1] ?? IconHistory;
                    return (
                        <div key={entry.id} className="cp-tl-item">
                            <span className="cp-tl-glyph" aria-hidden="true">
                                <Glyph />
                            </span>
                            <span className="cp-tl-main">
                                <span className="cp-tl-t">{entry.summary}</span>
                                <span className="cp-tl-d">
                                    {entry.actor.name}
                                    {entry.serverName && (
                                        <>
                                            {" · "}
                                            <span className="mono">{entry.serverName}</span>
                                        </>
                                    )}
                                </span>
                            </span>
                            <RelativeTime at={entry.createdAt} className="cp-tl-end" />
                        </div>
                    );
                })}
            />
        </div>
    );
}
