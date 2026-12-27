const mocks = vi.hoisted(() => ({ exec: vi.fn() }));

vi.mock("./postgres-exec.service", () => ({ default: { run: mocks.exec } }));

import { createTestApp } from "@/__tests__/app-test.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import connectionPoolerService from "./connection-pooler.service";

const postgres = createTestApp({
    id: "db-1",
    appType: "POSTGRES",
    connectionPooling: true,
    variables: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "secret", POSTGRES_DB: "shop" },
    appPorts: [{ id: "p", appId: "db-1", port: 5432, protocol: "TCP" }] as never,
});

// Where the pooler runs, how it rolls and how it is removed: connection-pooler.integration.spec.ts.
describe("ConnectionPoolerService", () => {
    afterEach(() => vi.unstubAllEnvs());
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_ENCRYPTION_KEY", "test-key");
    });

    it("creates the pooler's role in the running database", async () => {
        mocks.exec.mockResolvedValueOnce("");
        await connectionPoolerService.prepareDatabase(postgres);
        expect(mocks.exec).toHaveBeenCalledWith(postgres, expect.stringContaining("ALTER ROLE pgbouncer WITH LOGIN"));

        mocks.exec.mockRejectedValueOnce(new ServiceException("Start Shop DB and try again."));
        await expect(connectionPoolerService.prepareDatabase(postgres)).rejects.toThrow("Start Shop DB and try again.");

        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.exec.mockRejectedValueOnce(new Error("ERROR: permission denied"));
        await expect(connectionPoolerService.prepareDatabase(postgres)).rejects.toThrow(
            "PostgreSQL refused the pooler's role. Check the database logs and try again.",
        );
    });
});
