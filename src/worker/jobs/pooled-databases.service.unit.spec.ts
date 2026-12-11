const mocks = vi.hoisted(() => ({ scheduleJob: vi.fn() }));

vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/apps/app.service", () => ({ default: {} }));
vi.mock("@/server/apps/connection-pooler.service", () => ({ default: {} }));
vi.mock("@/server/deployments/app-deployment.service", () => ({ default: {} }));

import pooledDatabasesService from "./pooled-databases.service";

// When it prepares a database: connection-pooler.integration.spec.ts. After a real restore: connection-pooler.pgbouncer.integration.spec.ts.
describe("PooledDatabasesService", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("runs every ten seconds, except while an encryption key rotation prepares every database itself", () => {
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "old-key");
        pooledDatabasesService.configure();
        expect(mocks.scheduleJob).not.toHaveBeenCalled();

        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "");
        pooledDatabasesService.configure();
        expect(mocks.scheduleJob).toHaveBeenCalledWith("pooled-databases", "*/10 * * * * *", expect.any(Function));
    });
});
