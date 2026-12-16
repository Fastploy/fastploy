import { IconBellRingingFilled } from "@tabler/icons-react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useAlertReads } from "@/web/lib/hooks/use-alerts";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { usePhoneScreen } from "@/web/lib/hooks/use-project-route";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { cn } from "@/web/lib/utils/utils";
import { AlertDetail } from "./alert-detail";
import { alertEmailState, alertQueues, chunked, isRowRead, unreadLine } from "./alerts.utils";
import { AlertsEmpty } from "./alerts-empty";
import { AlertQueue } from "./alerts-list";

type Tab = "open" | "resolved";

/** The address's chosen Alert and tab, and moving between them in place; `push` makes a step a browser Back undoes. */
function useAlertSelection() {
    const params = useSearchParams();
    const navigate = useNavigate();
    const pathname = usePageLocation((location) => location.pathname);
    const set = (changes: Record<string, string | null>, push = false) => {
        const next = new URLSearchParams(params);
        for (const [key, value] of Object.entries(changes)) {
            if (value === null) next.delete(key);
            else next.set(key, value);
        }
        CatchUtils.detach(
            navigate({ href: `${pathname}${next.size ? `?${next}` : ""}`, replace: !push, resetScroll: false }),
            "show an Alert",
        );
    };
    return {
        resolvedTab: params.get("tab") === "resolved",
        alertId: params.get("alert") ?? undefined,
        set,
    };
}

/**
 * The Alert beside the queue on a wide screen when the address names none: the first one each tab showed, kept while
 * it is still listed, so an Alert arriving above it, or it resolving, never swaps what is being read.
 */
function usePinnedAlert(tab: Tab, first: string | undefined) {
    const [pinned, setPinned] = useState<Partial<Record<Tab, string>>>({});
    // Pinned in render, the moment a tab first has an Alert to show, so the first paint already holds it.
    if (!pinned[tab] && first) setPinned({ ...pinned, [tab]: first });
    return pinned[tab] ?? first;
}

/**
 * On a phone the queue and the Alert take turns: opening one moves focus to its heading, and coming back returns it to
 * the row it was opened from.
 */
function usePhoneFocus(alertId: string | undefined) {
    const phone = usePhoneScreen();
    const opening = useRef(false);
    const last = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (!phone) return;
        if (alertId && opening.current) document.querySelector<HTMLElement>(".a-detail .a-title")?.focus();
        if (!alertId && last.current) {
            const from = last.current;
            [...document.querySelectorAll<HTMLElement>(".a-item")].find((row) => row.dataset.alertId === from)?.focus();
        }
        opening.current = false;
        last.current = alertId;
    }, [alertId, phone]);
    return { phone, willOpen: () => (opening.current = true) };
}

/**
 * The queues, the tab, and the Alert shown beside them: the one the address names, else the tab's pinned one; and the
 * ways to choose another, change tab, or go back to the queue.
 */
function useShownAlert(alerts: AlertRow[]) {
    const router = useRouter();
    const selection = useAlertSelection();
    const focus = usePhoneFocus(selection.alertId);
    const pushedFor = useRef<string | undefined>(undefined);
    // Unread first, as they were when the page loaded, so a row marked here stays where it is; newest first within.
    const [readAtLoad] = useState(() => new Set(alerts.filter((alert) => alert.read).map(({ id }) => id)));
    // A link to an Alert that was already resolved opens on the Resolved tab; one resolving while read stays put.
    const [resolvedAtLoad] = useState(() => new Set(alerts.filter((alert) => alert.resolvedAt).map(({ id }) => id)));
    const queues = alertQueues(alerts, readAtLoad);
    const rowOf = (id?: string) => [...queues.open, ...queues.resolved].find((row) => row.some((a) => a.id === id));
    const asked = rowOf(selection.alertId);
    const linkedResolved = selection.alertId !== undefined && resolvedAtLoad.has(selection.alertId);
    const tab: Tab = selection.resolvedTab || linkedResolved ? "resolved" : "open";
    const pinned = usePinnedAlert(tab, queues[tab][0]?.[0].id);
    const select = (id: string, how: "click" | "key") => {
        const open = focus.phone && how === "click";
        if (open) focus.willOpen();
        pushedFor.current = open ? id : pushedFor.current;
        selection.set({ alert: id, tab: tab === "resolved" ? "resolved" : null }, open);
    };
    // Back on a phone undoes the step that opened the Alert, so the browser's Back and this one agree; an Alert opened
    // from a link has no such step, so Back just leaves it.
    const back = () => {
        if (pushedFor.current === selection.alertId) router.history.back();
        else selection.set({ alert: null });
        pushedFor.current = undefined;
    };
    return {
        queues,
        tab,
        asked,
        shown: asked ?? rowOf(pinned) ?? queues[tab][0],
        select,
        showTab: (value: Tab) => selection.set({ tab: value === "resolved" ? "resolved" : null, alert: null }),
        back,
    };
}

/** The queue's title, its tabs with their counts, and the way to Notification settings for those who manage them. */
function ListHead({ open, resolved, canManage }: { open: number; resolved: number; canManage: boolean }) {
    return (
        <div className="a-list-head">
            <h1>Alerts</h1>
            <TabsList className="sm">
                <TabsTrigger value="open">
                    Open <span className="count">{open}</span>
                </TabsTrigger>
                <TabsTrigger value="resolved">
                    Resolved <span className="count">{resolved}</span>
                </TabsTrigger>
            </TabsList>
            {canManage && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button variant="ghost" size="icon-sm" asChild>
                            <Link href="/settings/notifications" aria-label="Notification settings">
                                <IconBellRingingFilled aria-hidden />
                            </Link>
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>Notification settings</TooltipContent>
                </Tooltip>
            )}
        </div>
    );
}

/** How many open Alerts are unread, and marking them all read, 200 to a request as the server takes them. */
function OpenSub({ open, onMarkAll }: { open: AlertRow[][]; onMarkAll: (ids: string[]) => void }) {
    const unread = open.filter((row) => !isRowRead(row));
    return (
        <div className="a-sub">
            <span>{unreadLine(open)}</span>
            {unread.length > 0 && (
                <Button variant="ghost" size="xs" onClick={() => onMarkAll(unread.flat().map(({ id }) => id))}>
                    Mark all as read
                </Button>
            )}
        </div>
    );
}

/**
 * The queue and the chosen Alert beside it. The chosen Alert and tab are in the address (`?alert=…&tab=resolved`), so a
 * link opens one; on a phone the queue and the Alert take turns.
 */
export function AlertsWorkspace({ alerts }: { alerts: AlertRow[] }) {
    const { permissions } = usePermissions();
    const canManage = Boolean(permissions?.can.manageOrganization);
    // Read as the page opens, so the Alert's footer says who hears of it without growing under the reader.
    const notifications = useApiQuery(appContracts.getNotifications, {}, { enabled: canManage });
    const reads = useAlertReads();
    const { queues, tab, asked, shown, select, showTab, back } = useShownAlert(alerts);
    const nothingOpen = tab === "open" && queues.open.length === 0;
    return (
        <div className={cn("alerts", asked && "show-detail", nothingOpen && "is-empty")}>
            <Tabs value={tab} onValueChange={(value) => showTab(value as Tab)} asChild>
                <section className="a-list" aria-label="Alerts">
                    <ListHead open={queues.open.length} resolved={queues.resolved.length} canManage={canManage} />
                    <TabsContent value="open" className="a-panel mt-0">
                        <OpenSub
                            open={queues.open}
                            onMarkAll={(ids) => {
                                for (const chunk of chunked(ids)) reads.mark(chunk, true);
                            }}
                        />
                        <div className="a-items">
                            <AlertQueue
                                rows={queues.open}
                                label="Open Alerts"
                                selectedId={shown?.[0].id}
                                onSelect={select}
                                emptyNote="No open Alerts."
                            />
                        </div>
                    </TabsContent>
                    <TabsContent value="resolved" className="a-panel mt-0">
                        <div className="a-sub">
                            <span>Resolved in the last 7 days</span>
                        </div>
                        <div className="a-items">
                            <AlertQueue
                                rows={queues.resolved}
                                label="Resolved Alerts"
                                selectedId={shown?.[0].id}
                                onSelect={select}
                                emptyNote="Nothing resolved in the last 7 days."
                            />
                        </div>
                    </TabsContent>
                </section>
            </Tabs>
            <section className="a-detail" aria-label="Alert">
                <div className="a-detail-in">
                    {nothingOpen ? (
                        <AlertsEmpty onShowResolved={() => showTab("resolved")} canManageNotifications={canManage} />
                    ) : (
                        shown && (
                            <AlertDetail
                                key={shown[0].id}
                                row={shown}
                                onRead={() =>
                                    reads.mark(
                                        shown.map(({ id }) => id),
                                        !isRowRead(shown),
                                    )
                                }
                                onBack={back}
                                canManageNotifications={canManage}
                                emails={alertEmailState(canManage, notifications)}
                            />
                        )
                    )}
                </div>
            </section>
        </div>
    );
}
