import { bind } from "@/api/bind";
import { LOG_NOT_KEPT } from "@/server/deployments/deployment-log-retention.utils";
import deploymentLogService from "@/server/deployments/deployment-logs.service";
import { ensureReadApp } from "@/server/utils/shared-authorization.utils";
import { recheckStreamAccess } from "@/server/utils/stream-access.utils";
import { streamContracts } from "@/shared/contracts/raw/streams";
import { ServiceException } from "@/shared/model/service.exception.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import { SSE_HEADERS, viewerRoom } from "./sse";

export const buildLogsRoute = bind(streamContracts.streamBuildLogs, async ({ identity, body, request }) => {
    const { deploymentId, offset } = body;
    const appId = await deploymentLogService.getOwnerAppId(deploymentId);
    if (!appId) return refuseMissingLog(identity, deploymentId);
    await ensureReadApp(identity, appId);
    const session = identity.session;

    let closeListenerFunc: (() => void) | undefined;
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let stopRecheck: (() => void) | undefined;
    const room = viewerRoom();
    const stop = () => {
        closed = true;
        room.freed();
        if (heartbeat) clearInterval(heartbeat);
        stopRecheck?.();
        closeListenerFunc?.();
        closeListenerFunc = undefined;
    };

    const encoder = new TextEncoder();
    const customReadable = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"));
            stopRecheck = recheckStreamAccess(
                request.headers,
                session,
                (current) => UserGroupUtils.sessionHasReadAccessForApp(current, appId),
                () => {
                    stop();
                    controller.close();
                },
            );
            const innerFunc = async () => {
                heartbeat = setInterval(() => {
                    if (!closed && (controller.desiredSize ?? 0) > 0)
                        controller.enqueue(encoder.encode(": heartbeat\n\n"));
                }, 15_000);
                closeListenerFunc = await deploymentLogService.getLogsStream(
                    deploymentId,
                    async (text, nextOffset) => {
                        if (closed) return;
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text, offset: nextOffset })}\n\n`));
                        await room.wait(controller);
                    },
                    offset,
                );
                if (closed) stop();
            };
            void innerFunc().catch((error) => {
                if (closed) return;
                console.error(`[BuildLogs] Build log stream failed for deployment ${deploymentId}`, error);
                stop();
                controller.error(error);
            });
        },
        pull: room.freed,
        cancel: stop,
    });

    return new Response(customReadable, { headers: SSE_HEADERS });
});

/** Only someone who may read its App learns that retention deleted its log. */
async function refuseMissingLog(identity: Parameters<typeof ensureReadApp>[0], deploymentId: string): Promise<never> {
    const prunedFrom = await deploymentLogService.appOfPrunedLog(deploymentId);
    if (!prunedFrom) throw new ServiceException("Deployment log not found.");
    await ensureReadApp(identity, prunedFrom);
    throw new ServiceException(LOG_NOT_KEPT);
}
