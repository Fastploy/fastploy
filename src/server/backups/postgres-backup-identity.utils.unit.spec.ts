import { assertPostgresBackupIdentity, postgresBackupIdentity } from "./postgres-backup-identity.utils";

describe("Physical backup identity", () => {
    const identity = { databaseName: "app", username: "postgres", password: "a secret" };
    it("accepts the same managed identity without exposing its credentials", () => {
        const fingerprint = postgresBackupIdentity("recovery-key", identity);
        expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(fingerprint).not.toContain(identity.password);
        expect(() => assertPostgresBackupIdentity(fingerprint, "recovery-key", identity)).not.toThrow();
    });
    it.each(["databaseName", "username", "password"] as const)("rejects changed %s", (field) => {
        expect(() =>
            assertPostgresBackupIdentity(postgresBackupIdentity("recovery-key", identity), "recovery-key", {
                ...identity,
                [field]: "changed",
            }),
        ).toThrow("changed since this Backup");
    });
    it("rejects an artifact without trustworthy identity metadata", () => {
        expect(() => assertPostgresBackupIdentity(null, "recovery-key", identity)).toThrow("can't be restored");
    });
});
