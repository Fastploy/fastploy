import { bind } from "@/api/bind";
import backupCatalogService from "@/server/backups/backup-catalog.service";
import { recheckStreamAccess } from "@/server/utils/stream-access.utils";
import { streamContracts } from "@/shared/contracts/raw/streams";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import { SSE_HEADERS } from "./sse";

export const backupStatusRoute = bind(streamContracts.streamBackupStatus, async ({ identity, request }) => {
    const session = identity.session;
    const encoder = new TextEncoder();
    let stopped = false;
    let publishing = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastPayload = "";
    let lastEmissionAt = 0;
    let stopRecheck: (() => void) | undefined;
    const stop = () => {
        stopped = true;
        if (timer) clearInterval(timer);
        stopRecheck?.();
    };

    const stream = new ReadableStream({
        async start(controller) {
            stopRecheck = recheckStreamAccess(
                request.headers,
                session,
                UserGroupUtils.sessionHasAccessToBackups,
                () => {
                    stop();
                    controller.close();
                },
            );
            const publish = async () => {
                // A browser that has not read the last one gets the newest once it did.
                if (stopped || publishing || (controller.desiredSize ?? 0) <= 0) return;
                publishing = true;
                try {
                    const payload = JSON.stringify(await backupCatalogService.getRows(session.organizationId));
                    if (payload !== lastPayload) {
                        lastPayload = payload;
                        lastEmissionAt = Date.now();
                        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
                    } else if (Date.now() - lastEmissionAt >= 10_000) {
                        lastEmissionAt = Date.now();
                        controller.enqueue(encoder.encode(": heartbeat\n\n"));
                    }
                } catch (error) {
                    if (!stopped) console.error("Backup status stream failed", error);
                } finally {
                    publishing = false;
                }
            };
            await publish();
            if (!stopped) timer = setInterval(() => void publish(), 1_500);
        },
        cancel: stop,
    });

    return new Response(stream, { headers: SSE_HEADERS });
});
