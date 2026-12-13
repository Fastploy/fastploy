import type { OutputOf } from "@/shared/api/client";
import { securityContracts } from "@/shared/contracts/app/security";
import EmptyState from "@/web/components/custom/empty-state";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Card, CardContent } from "@/web/components/ui/card";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { Loaded } from "./security-queries";

/** The Compute's Security activity history, newest first: what changed, on which Server, by whom. */
export default function SecurityActivity({ computeId }: { computeId: string }) {
    const query = useApiQuery(securityContracts.listComputeSecurityActivity, { params: { computeId } });
    return <Loaded query={query}>{(activity) => <ActivityList activity={activity} />}</Loaded>;
}

function ActivityList({ activity }: { activity: OutputOf<typeof securityContracts.listComputeSecurityActivity> }) {
    const paged = usePagedItems(activity);
    return (
        <Card>
            <CardContent>
                {activity.length === 0 ? (
                    <EmptyState size="sm" title="No security activity yet" />
                ) : (
                    <div>
                        <ListRowGroup>
                            {paged.items.map((entry) => (
                                <ListRow key={entry.id} density="comfortable" className="items-start">
                                    <div className="min-w-0 flex-1 space-y-1">
                                        <p className="text-copy-13 text-foreground">{entry.summary}</p>
                                        <p className="text-copy-13 text-muted-foreground">
                                            {entry.actor.name}
                                            {entry.serverName && (
                                                <>
                                                    {" · "}
                                                    <span className="font-mono">{entry.serverName}</span>
                                                </>
                                            )}
                                        </p>
                                    </div>
                                    <RelativeTime
                                        at={entry.createdAt}
                                        className="text-copy-13 text-muted-foreground tabular-nums"
                                    />
                                </ListRow>
                            ))}
                        </ListRowGroup>
                        {paged.pager}
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
