import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import backupExecutionService from "./backup-execution.service";
import volumeBackupService from "./volume-backup.service";

/** A Backup taken now rather than at its schedule's time, by the service that runs that kind of schedule. */
class ManualBackupService {
    async start(organizationId: string, policy: { id: string; kind: string }) {
        if (policy.kind === "DATABASE_LOGICAL" || policy.kind === "POSTGRES_PHYSICAL")
            return backupExecutionService.startManual(organizationId, policy.id);
        if (policy.kind === "VOLUME") return volumeBackupService.startManual(organizationId, policy.id);
        throw new ServiceException("This backup schedule can't run manually. Wait for its next run.");
    }

    /**
     * The database's own Backup, else its data Volume's: Redis, and a database whose only schedule is its Volume's, have
     * no other.
     */
    async startForApp(organizationId: string, appId: string) {
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: {
                organizationId,
                appId,
                deletedAt: null,
                enabled: true,
                kind: { in: ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL", "VOLUME"] },
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, kind: true },
        });
        const policy = policies.find(({ kind }) => kind !== "VOLUME") ?? policies[0];
        if (!policy)
            throw new ServiceException("This database has no Backup schedule. Add one on Backups or in fastploy.yaml.");
        return this.start(organizationId, policy);
    }
}

const manualBackupService = new ManualBackupService();
export default manualBackupService;
