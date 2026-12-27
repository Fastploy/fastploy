const mocks = vi.hoisted(() => ({ app: vi.fn(), run: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { app: { findUniqueOrThrow: mocks.app } } } }));
vi.mock("./database-exec.service", () => ({ default: { run: mocks.run } }));

import databaseSpaceService from "./database-space.service";

const app = (appType: string, volumes = [{ id: "volume-1", containerMountPath: "/data" }]) => ({
    id: "db-1",
    name: "db",
    appType,
    appVolumes: volumes,
});

it("counts a running database's Volume, and says nothing of one that does not answer or an App", async () => {
    mocks.app.mockResolvedValue(app("POSTGRES"));
    mocks.run.mockResolvedValueOnce("8\t./18/docker/base\n4\t./18/docker/pg_wal\n");
    expect(await databaseSpaceService.of("db-1")).toEqual({ volumeId: "volume-1", dataBytes: 8_192, logBytes: 4_096 });
    mocks.run.mockRejectedValueOnce(new Error("Start db and try again."));
    expect(await databaseSpaceService.of("db-1")).toBeNull();

    mocks.run.mockClear();
    mocks.app.mockResolvedValueOnce(app("APP"));
    expect(await databaseSpaceService.of("db-1")).toBeNull();
    mocks.app.mockResolvedValueOnce(app("POSTGRES", []));
    expect(await databaseSpaceService.of("db-1")).toBeNull();
    expect(mocks.run).not.toHaveBeenCalled();
});
