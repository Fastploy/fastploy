import { bind } from "@/api/bind";
import deploymentLiveStatusService, { type AppLookupInfo } from "@/server/deployments/deployment-live-status.service";
import { type LiveStatusEvent, liveStatusEvents } from "@/server/deployments/live-status-events.utils";
import { recheckStreamAccess } from "@/server/utils/stream-access.utils";
import { streamContracts } from "@/shared/contracts/raw/streams";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import { SSE_HEADERS } from "./sse";

/** The live status of every App the person may read, as Server-Sent Events. */
export const deploymentStatusRoute = bind(streamContracts.streamDeploymentStatus, async ({ identity, request }) => {
    const session = identity.session;
    const appLookup = await deploymentLiveStatusService.getAppLookupForSession(session);
    return new Response(liveStatusStream(request, session, appLookup), { headers: SSE_HEADERS });
});

/** Events a browser may leave unread before its stream ends; it connects again for a fresh snapshot. */
const MAX_UNREAD_EVENTS = 1_000;

function liveStatusStream(request: Request, initialSession: UserSession, initialAppLookup: Map<string, AppLookupInfo>) {
    let session = initialSession;
    let appLookup = initialAppLookup;
    const encoder = new TextEncoder();
    let shouldStopStreaming = false;
    let unsubscribeFromLiveStatus: (() => void) | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let stopRecheck: (() => void) | undefined;
    const stop = () => {
        shouldStopStreaming = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        stopRecheck?.();
        unsubscribeFromLiveStatus?.();
        unsubscribeFromLiveStatus = undefined;
    };

    return new ReadableStream({
        start(controller) {
            const sendData = (data: unknown) => {
                if (shouldStopStreaming) return;
                try {
                    if ((controller.desiredSize ?? 0) < -MAX_UNREAD_EVENTS)
                        throw new Error("The browser stopped reading.");
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
                } catch (e) {
                    console.error(`[ENQUEUE ERROR] Error while enqueueing Deployment Status data: `, e);
                    stop();
                    controller.error(e);
                }
            };

            controller.enqueue(encoder.encode(": connected\n\n"));
            // Apps the viewer may no longer read stop reporting; losing the session or membership ends the stream.
            stopRecheck = recheckStreamAccess(
                request.headers,
                session,
                (current) => {
                    session = current;
                    appLookup = new Map(
                        [...appLookup].filter(([appId]) => UserGroupUtils.sessionHasReadAccessForApp(current, appId)),
                    );
                    return true;
                },
                () => {
                    stop();
                    controller.close();
                },
            );
            heartbeatTimer = setInterval(() => {
                if (!shouldStopStreaming && (controller.desiredSize ?? 0) > 0) {
                    controller.enqueue(encoder.encode(": heartbeat\n\n"));
                }
            }, 10_000);

            const initialize = async () => {
                /** So a change that leaves its status as it was sends nothing. */
                const sent = new Map<string, string>();
                let loading = true;
                const buffered: LiveStatusEvent[] = [];
                const sendStatuses = (statuses: AppLiveStatusModel[]) => {
                    for (const status of statuses) {
                        const json = JSON.stringify(status);
                        if (sent.get(status.appId) === json) continue;
                        sent.set(status.appId, json);
                        sendData(status);
                    }
                };
                const appsOf = async (event: LiveStatusEvent) => {
                    if ("computeId" in event)
                        return [...appLookup]
                            .filter(([, info]) => info.computeId === event.computeId)
                            .map(([id]) => id);
                    if (!appLookup.has(event.appId))
                        appLookup = await deploymentLiveStatusService.getAppLookupForSession(session);
                    return appLookup.has(event.appId) ? [event.appId] : [];
                };
                const pending = new Set<string>();
                let reading: Promise<void> | undefined;
                // Done in the step that finds nothing pending, so a change arriving as the last read settles starts one.
                const readPending = async () => {
                    try {
                        while (pending.size > 0 && !shouldStopStreaming) {
                            const appIds = [...pending];
                            pending.clear();
                            sendStatuses(await deploymentLiveStatusService.statusOf(appIds));
                        }
                    } finally {
                        reading = undefined;
                    }
                };
                /**
                 * One read in flight, which reads again for the Apps that changed meanwhile: reads that finish out of
                 * order would send an earlier status after a later one, such as Deploying after the rollout failed, and
                 * a burst of changes costs one read rather than one each.
                 */
                const handleLiveStatus = async (event: LiveStatusEvent) => {
                    if (shouldStopStreaming) return;
                    if (loading) {
                        buffered.push(event);
                        return;
                    }
                    for (const appId of await appsOf(event)) pending.add(appId);
                    if (pending.size === 0 || shouldStopStreaming) return;
                    reading ??= readPending();
                    return reading;
                };
                // Changes sent while this process could not listen are lost: the browser reconnects for a fresh snapshot.
                unsubscribeFromLiveStatus = liveStatusEvents.subscribe(handleLiveStatus, () => {
                    stop();
                    controller.close();
                });
                // Subscribe before the snapshot so a change committed during the read cannot fall into a gap.
                try {
                    const initialStatus = await deploymentLiveStatusService.statusOf([...appLookup.keys()]);
                    for (const status of initialStatus) sent.set(status.appId, JSON.stringify(status));
                    sendData(initialStatus);
                } catch (e) {
                    if (!shouldStopStreaming) console.error("Error fetching initial status", e);
                }
                loading = false;
                // react-doctor-disable-next-line react-doctor/async-await-in-loop -- buffered changes replay in arrival order, each read after the one before.
                for (const event of buffered.splice(0)) await handleLiveStatus(event);
            };
            void initialize().catch((error) => {
                if (shouldStopStreaming) return;
                stop();
                controller.error(error);
            });
        },
        cancel: stop,
    });
}
