import type { Prisma } from "@prisma/client";
import type * as z from "zod";
import type { agentStorageReportZodModel } from "@/shared/agent-protocol/v1/reports";
import dataAccess from "../adapters/db.client";
import volumeWorkService from "../backups/volume-work.service";
import volumeSnapshotService from "../runtime/volume-snapshot.service";
import { databaseNow } from "../utils/database-now.utils";

type StorageReport = z.infer<typeof agentStorageReportZodModel>;

class ServerStorageService {
    async recordReport(serverId: string, report: StorageReport) {
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { storageReport: report as Prisma.InputJsonValue, storageReportedAt: await databaseNow() },
            select: { id: true },
        });
        await volumeWorkService.reconcile(serverId);
        await volumeSnapshotService.reclaim(serverId, report);
    }
}

const serverStorageService = new ServerStorageService();
export default serverStorageService;
