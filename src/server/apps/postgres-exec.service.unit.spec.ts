const mocks = vi.hoisted(() => ({ replicas: vi.fn(), run: vi.fn() }));

vi.mock("../runtime/runtime-client", () => ({
    default: { liveReplicas: mocks.replicas, runInContainer: mocks.run },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import postgresExecService from "./postgres-exec.service";

const postgres = createTestApp({
    id: "db-1",
    name: "Shop DB",
    appType: "POSTGRES",
    variables: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "secret", POSTGRES_DB: "shop" },
    appPorts: [{ id: "p", appId: "db-1", port: 5432, protocol: "TCP" }] as never,
});
const replica = (id: string, ready: boolean) => ({
    id,
    replicaId: id,
    appId: "db-1",
    environmentId: postgres.environmentId,
    serverId: "server-1",
    phase: ready ? "RUNNING" : "STARTING",
    ready,
    restarts: 0,
});
const exited = { code: 0, signal: null, oomKilled: false, error: null };

describe("PostgresExecService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.run.mockResolvedValue({ stdout: "", stderr: "", exit: exited, failed: false });
        mocks.replicas.mockResolvedValue([replica("r-starting", false), replica("r-ready", true)]);
    });

    it("runs SQL as the App's user in its database on a ready Replica and returns the output", async () => {
        mocks.run.mockResolvedValue({ stdout: "42\n", stderr: "", exit: exited, failed: false });
        await expect(postgresExecService.run(postgres, "SELECT 42")).resolves.toBe("42");
        expect(mocks.replicas).toHaveBeenCalledWith("db-1");
        const [target, command, timeout] = mocks.run.mock.calls[0];
        expect(target).toMatchObject({ replicaId: "r-ready", environmentId: postgres.environmentId });
        expect(timeout).toBe(60);
        const [shell, flag, script, argv0, user, database, sql] = command;
        expect([shell, flag, argv0, user, database, sql]).toEqual(["sh", "-c", "psql", "app", "shop", "SELECT 42"]);
        expect(script).toContain('psql -X --no-password -v ON_ERROR_STOP=1 -U "$1" -d "$2" -Atc "$3"');
    });

    it("rejects with PostgreSQL's error text", async () => {
        mocks.run.mockResolvedValue({
            stdout: "",
            stderr: "ERROR:  syntax error",
            exit: { ...exited, code: 1 },
            failed: true,
        });
        await expect(postgresExecService.run(postgres, "SELEC")).rejects.toThrow("ERROR:  syntax error");
    });

    it("says PostgreSQL did not answer when the command never finishes or its Server cannot be reached", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        const answer = "PostgreSQL did not answer. Check that it is running and try again.";
        mocks.run.mockResolvedValueOnce({
            stdout: "",
            stderr: "",
            exit: { ...exited, code: -1, error: "The command did not finish within 60 seconds." },
            failed: true,
        });
        await expect(postgresExecService.run(postgres, "SELECT 1")).rejects.toThrow(answer);
        mocks.run.mockRejectedValueOnce(new Error("The Server could not be reached"));
        await expect(postgresExecService.run(postgres, "SELECT 1")).rejects.toThrow(answer);
    });

    it("needs a running PostgreSQL App", async () => {
        mocks.replicas.mockResolvedValue([replica("r-starting", false)]);
        await expect(postgresExecService.run(postgres, "SELECT 1")).rejects.toThrow("Start Shop DB and try again.");

        await expect(postgresExecService.run({ ...postgres, appType: "MYSQL" }, "SELECT 1")).rejects.toThrow(
            "This is available for PostgreSQL only.",
        );
    });
});
