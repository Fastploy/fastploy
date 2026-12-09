import dataAccess from "../adapters/db.client";

class RestoreRunContextService {
    async getPreparing(organizationId: string, restoreId: string) {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, organizationId, status: "PREPARING", artifactId: { not: null } },
            include: { artifact: { include: { run: { include: { policy: true } } } } },
        });
        return restore?.artifact ? { ...restore, artifact: restore.artifact } : null;
    }
}

const restoreRunContextService = new RestoreRunContextService();
export default restoreRunContextService;
