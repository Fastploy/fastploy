const mocks = vi.hoisted(() => ({ runInContainer: vi.fn(), replicas: vi.fn() }));

vi.mock("../runtime/runtime-client", () => ({ default: { runInContainer: mocks.runInContainer } }));
vi.mock("../adapters/db.client", () => ({ default: { client: { replica: { findMany: mocks.replicas } } } }));

import { HOLD_COMMAND } from "./connection-pooler.utils";
import databasePauseService from "./database-pause.service";

describe("DatabasePauseService", () => {
    it("writes PostgreSQL's memory out, then holds its poolers' queries, and lets it stop when either cannot", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const replica = { appId: "db-1", environmentId: "env-1", serverId: "server-1" };
        mocks.replicas.mockImplementation(({ where }) =>
            Promise.resolve([{ id: where.role === "APP" ? "database" : "pooler", ...replica }]),
        );
        mocks.runInContainer.mockResolvedValueOnce({ stderr: "ERROR", exit: { code: 1, error: null }, failed: true });
        mocks.runInContainer.mockRejectedValueOnce(new Error("The Server is away."));

        await databasePauseService.beforeStop(["db-1"]);

        expect(mocks.runInContainer.mock.calls).toEqual([
            [
                { ...replica, replicaId: "database" },
                expect.arrayContaining([expect.stringContaining("CHECKPOINT")]),
                60,
            ],
            [{ ...replica, replicaId: "pooler" }, HOLD_COMMAND, 5],
        ]);
        expect(warn).toHaveBeenCalledTimes(2);
    });
});
