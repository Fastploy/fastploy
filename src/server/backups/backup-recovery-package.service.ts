import { createHmac } from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { restorableSchedules } from "./backup-policy.utils";

type RecoveryPackagePayload = {
    version: 1;
    organizationId: string;
    createdAt: string;
    policy: {
        id: string;
        name: string;
        kind: "DATABASE_LOGICAL" | "POSTGRES_PHYSICAL";
        engine: string;
        objectPrefix: string;
    };
    storage: { endpoint: string; region: string; bucket: string; usePathStyle: boolean };
    recoveryKey: string;
};

class BackupRecoveryPackageService {
    async export(organizationId: string, policyId: string): Promise<string> {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: {
                id: policyId,
                organizationId,
                ...restorableSchedules(),
                kind: { in: ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL"] },
            },
            include: { storageConnection: true },
        });
        if (!policy?.databaseEngine) throw new ServiceException("Backup schedule not found.");
        // The package lets someone restore without Fastploy, from a bucket they can open; Fastploy's is not one.
        if (policy.storageConnection.managed)
            throw new ServiceException(
                "Fastploy Backups restore only through Fastploy. For a recovery package, back up to your own Storage Connection.",
            );
        const recoveryKey = CryptoUtils.decrypt(policy.encryptedRecoveryKey);
        const payload: RecoveryPackagePayload = {
            version: 1,
            organizationId,
            createdAt: new Date().toISOString(),
            policy: {
                id: policy.id,
                name: policy.name,
                kind: policy.kind as RecoveryPackagePayload["policy"]["kind"],
                engine: policy.databaseEngine,
                objectPrefix: `organizations/${organizationId}/backup-policies/${policy.id}/runs/`,
            },
            storage: {
                endpoint: policy.storageConnection.endpoint,
                region: policy.storageConnection.region,
                bucket: policy.storageConnection.bucketName,
                usePathStyle: policy.storageConnection.usePathStyle,
            },
            recoveryKey,
        };
        const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
        const signature = createHmac("sha256", recoveryKey).update(encodedPayload).digest("hex");
        return JSON.stringify({ format: "FASTPLOY_RECOVERY_PACKAGE", payload: encodedPayload, signature, version: 1 });
    }
}

const backupRecoveryPackageService = new BackupRecoveryPackageService();
export default backupRecoveryPackageService;
