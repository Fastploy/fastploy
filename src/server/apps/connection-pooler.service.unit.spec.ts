const mocks = vi.hoisted(() => ({ exec: vi.fn(), runInContainer: vi.fn(), poolers: vi.fn() }));

vi.mock("./postgres-exec.service", () => ({ default: { run: mocks.exec } }));
vi.mock("../runtime/runtime-client", () => ({ default: { runInContainer: mocks.runInContainer } }));
vi.mock("../adapters/db.client", () => ({ default: { client: { replica: { findMany: mocks.poolers } } } }));

import { createTestApp } from "@/__tests__/app-test.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import connectionPoolerService from "./connection-pooler.service";
import { HOLD_COMMAND } from "./connection-pooler.utils";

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

    it("holds the queries at every ready pooler, and lets the database stop when one cannot", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const pooler = { appId: "db-1", environmentId: "env-1", serverId: "server-1" };
        mocks.poolers.mockResolvedValue([
            { id: "p-1", ...pooler },
            { id: "p-2", ...pooler },
        ]);
        const exit = { code: 0, error: null };
        mocks.runInContainer.mockResolvedValueOnce({ stdout: "", stderr: "", exit, failed: false });
        mocks.runInContainer.mockRejectedValueOnce(new Error("The Server is away."));
        await connectionPoolerService.holdQueries(["db-1"]);
        expect(mocks.runInContainer).toHaveBeenCalledWith({ ...pooler, replicaId: "p-1" }, HOLD_COMMAND, 5);
        expect(warn).toHaveBeenCalledOnce();
    });
});
