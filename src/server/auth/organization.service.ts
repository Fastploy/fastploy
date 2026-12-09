import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";

class OrganizationService {
    /** Pages read the name on every request, so there is no cache to refresh. */
    async rename(organizationId: string, name: string): Promise<void> {
        await dataAccess.client.organization.update({ where: { id: organizationId }, data: { name } });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "settings" });
    }
}

const organizationService = new OrganizationService();
export default organizationService;
