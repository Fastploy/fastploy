import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import { FIREWALL_EVIDENCE, firewallWorks } from "./server-firewall.utils";

class ServerActivationService {
    /**
     * Makes a new Server active, so it takes Apps, once its installation ended and its firewall is confirmed; asked
     * again whenever one of the two may have changed. A Server that is active stays so whatever its firewall does: its
     * Apps keep running.
     */
    async activate(serverId: string) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { status: true, computeId: true, enrollmentTokenId: true, ...FIREWALL_EVIDENCE },
        });
        if (server?.status !== "ENROLLING" || !server.enrollmentTokenId || !firewallWorks(server)) return;
        const installed = await dataAccess.client.serverInstallStep.findUnique({
            where: { setupCodeId_step: { setupCodeId: server.enrollmentTokenId, step: "installed" } },
            select: { state: true },
        });
        if (installed?.state !== "SUCCEEDED") return;
        await dataAccess.client.computeNode.updateMany({
            where: { id: serverId, status: "ENROLLING" },
            data: { status: "ACTIVE" },
        });
        await dataAccess.client.compute.updateMany({
            where: { id: server.computeId, status: "CONNECTING" },
            data: { status: "READY" },
        });
        liveChanges.publish({ topic: "compute", id: server.computeId });
    }
}

const serverActivationService = new ServerActivationService();
export default serverActivationService;
