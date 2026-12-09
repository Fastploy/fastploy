import { createHmac, timingSafeEqual } from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";

type DatabaseIdentity = { databaseName: string; username: string; password: string };
export function postgresBackupIdentity(recoveryKey: string, identity: DatabaseIdentity): string {
    return createHmac("sha256", recoveryKey)
        .update("fastploy.postgres.identity.v1\n")
        .update(JSON.stringify([identity.databaseName, identity.username, identity.password]))
        .digest("hex");
}

export function assertPostgresBackupIdentity(
    expected: string | null | undefined,
    recoveryKey: string,
    identity: DatabaseIdentity,
): void {
    if (!expected || !/^[a-f0-9]{64}$/.test(expected)) {
        throw new ServiceException("This Backup can't be restored. Take a new Backup.");
    }
    if (
        !timingSafeEqual(
            Buffer.from(expected, "hex"),
            Buffer.from(postgresBackupIdentity(recoveryKey, identity), "hex"),
        )
    ) {
        throw new ServiceException(
            "The database name, user or password changed since this Backup. Change them back to restore it.",
        );
    }
}
