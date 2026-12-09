import type { z } from "zod";
import type { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import type objectStorageConnectionService from "../connections/object-storage-connection.service";

export function backupRunnerStorage(
    storage: Awaited<ReturnType<typeof objectStorageConnectionService.getCredentials>>,
): z.input<typeof backupRunSpecModel>["storage"] {
    return {
        endpoint: storage.endpoint,
        region: storage.region,
        bucket: storage.bucketName,
        accessKey: storage.accessKeyId,
        secretKey: storage.secretKey,
        sessionToken: storage.sessionToken,
        usePathStyle: storage.usePathStyle,
        skipTlsVerify: false,
        storageClass: storage.storageClass ?? undefined,
    };
}
