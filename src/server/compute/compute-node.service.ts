import dataAccess from "../adapters/db.client";
import serverInstallProgressService from "./server-install-progress.service";

class ComputeNodeService {
    async getAllForCompute(organizationId: string, computeId: string) {
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { computeId, compute: { organizationId } },
            include: { cleanupTask: true },
            orderBy: { name: "asc" },
        });
        const installs = await serverInstallProgressService.unfinishedInstalls(nodes);
        return nodes.map((node) => ({ ...node, install: installs.get(node.id) ?? null }));
    }
}

const computeNodeService = new ComputeNodeService();
export default computeNodeService;
