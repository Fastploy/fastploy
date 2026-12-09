import dataAccess from "../adapters/db.client";

class ComputeNodeService {
    async getAllForCompute(organizationId: string, computeId: string) {
        return dataAccess.client.computeNode.findMany({
            where: { computeId, compute: { organizationId } },
            include: { cleanupTask: true },
            orderBy: { name: "asc" },
        });
    }
}

const computeNodeService = new ComputeNodeService();
export default computeNodeService;
