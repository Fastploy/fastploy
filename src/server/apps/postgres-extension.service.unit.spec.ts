const mocks = vi.hoisted(() => ({
    run: vi.fn(),
    membership: vi.fn(),
    planned: {
        neverRan: vi.fn(),
        waiting: vi.fn(),
        settle: vi.fn(),
        choose: vi.fn(),
        leaveOut: vi.fn(),
        list: vi.fn(),
    },
}));
vi.mock("../adapters/db.client", () => ({ default: { client: { stackMember: { findFirst: mocks.membership } } } }));
vi.mock("./planned-extension.service", () => ({ default: mocks.planned, catalogNamesOf: () => [] }));
vi.mock("./postgres-exec.service", () => ({ default: { run: mocks.run } }));
vi.mock("./app.service", () => ({ default: { getExtendedForExecution: async (id: string) => ({ id }) } }));

import { ServiceException } from "@/shared/model/service.exception.model";
import postgresExtensionService from "./postgres-extension.service";

const listed = [
    { name: "citext", defaultVersion: "1.6", installedVersion: null, schema: null, comment: "case-insensitive" },
    { name: "plpgsql", defaultVersion: "1.0", installedVersion: "1.0", schema: "pg_catalog", comment: "PL/pgSQL" },
    { name: "postgis-3", defaultVersion: "3.6", installedVersion: null, schema: null, comment: "alias" },
    { name: "vector", defaultVersion: "0.8.1", installedVersion: "0.8.1", schema: "public", comment: "vectors" },
];

describe("PostgresExtensionService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.membership.mockResolvedValue(null);
        mocks.planned.neverRan.mockResolvedValue(false);
        mocks.planned.waiting.mockResolvedValue(new Map());
        mocks.run.mockImplementation(async (_app: unknown, sql: string) =>
            sql.includes("pg_available_extensions") ? JSON.stringify(listed) : "",
        );
    });

    it("lists what the image offers, without internal extensions or PostGIS aliases", async () => {
        expect(await postgresExtensionService.list("db-1")).toEqual([
            {
                name: "citext",
                defaultVersion: "1.6",
                installedVersion: undefined,
                schema: undefined,
                comment: "case-insensitive",
            },
            {
                name: "vector",
                defaultVersion: "0.8.1",
                installedVersion: "0.8.1",
                schema: "public",
                comment: "vectors",
            },
        ]);
    });

    it("installs with the extensions it needs, and removes without CASCADE", async () => {
        await postgresExtensionService.install("db-1", "citext");
        await postgresExtensionService.remove("db-1", "vector");
        expect(mocks.run).toHaveBeenCalledWith({ id: "db-1" }, 'CREATE EXTENSION IF NOT EXISTS "citext" CASCADE');
        expect(mocks.run).toHaveBeenLastCalledWith({ id: "db-1" }, 'DROP EXTENSION IF EXISTS "vector"');
    });

    it("says which chosen extensions are still being added, and forgets a choice once it is created or removed", async () => {
        mocks.planned.waiting.mockResolvedValue(
            new Map([
                ["citext", "PostgreSQL refused: no."],
                ["vector", null],
            ]),
        );
        const [citext, vector] = await postgresExtensionService.list("db-1");
        expect(citext).toMatchObject({ waiting: true, problem: "PostgreSQL refused: no." });
        // It is there, whatever the choice still says.
        expect(vector).not.toHaveProperty("waiting");

        await postgresExtensionService.install("db-1", "citext");
        expect(mocks.planned.settle).toHaveBeenLastCalledWith("db-1", "citext");
        await postgresExtensionService.remove("db-1", "vector");
        expect(mocks.planned.settle).toHaveBeenLastCalledWith("db-1", "vector");
    });

    it("keeps a choice whose creation PostgreSQL refused", async () => {
        mocks.run.mockImplementation(async (_app: unknown, sql: string) => {
            if (sql.startsWith("CREATE")) throw new Error("ERROR:  permission denied");
            return JSON.stringify(listed);
        });
        await expect(postgresExtensionService.install("db-1", "citext")).rejects.toThrow("permission denied");
        expect(mocks.planned.settle).not.toHaveBeenCalled();
    });

    it("offers nothing to choose before the first deploy of an image that isn't Fastploy's", async () => {
        mocks.planned.neverRan.mockResolvedValue(true);
        expect(await postgresExtensionService.list("db-1")).toEqual([]);
        await expect(postgresExtensionService.install("db-1", "citext")).rejects.toThrow(
            "Deploy the database first: its own image decides which extensions it has.",
        );
        expect(mocks.planned.choose).not.toHaveBeenCalled();
        expect(mocks.run).not.toHaveBeenCalled();
    });

    it("keeps an extension fastploy.yaml lists, and removes the others", async () => {
        mocks.membership.mockResolvedValue({
            managedFields: JSON.stringify(["extensions.vector"]),
            overriddenFields: "[]",
            stack: { name: "shop" },
        });
        await expect(postgresExtensionService.remove("db-1", "vector")).rejects.toThrow(
            "The vector extension is managed by fastploy.yaml in Stack shop. Change extensions in the file instead.",
        );
        expect(mocks.run).not.toHaveBeenCalled();
        await postgresExtensionService.remove("db-1", "citext");
        expect(mocks.run).toHaveBeenCalledWith({ id: "db-1" }, 'DROP EXTENSION IF EXISTS "citext"');
    });

    it("refuses extensions the image doesn't offer before running anything", async () => {
        await expect(postgresExtensionService.install("db-1", "timescaledb")).rejects.toThrow(
            "This database's image doesn't include timescaledb.",
        );
        expect(mocks.run).toHaveBeenCalledTimes(1);
    });

    it.each([
        [
            "ERROR:  cannot drop extension vector because other objects depend on it",
            "Tables, indexes, or functions still use pgvector. Remove them first.",
        ],
        ["ERROR:  permission denied to create extension", "PostgreSQL refused: permission denied to create extension"],
    ])("explains %s", async (stderr, message) => {
        mocks.run.mockRejectedValueOnce(new Error(stderr));
        await expect(postgresExtensionService.remove("db-1", "vector")).rejects.toThrow(message);
    });

    it("passes on messages written for people and hides connection failures", async () => {
        mocks.run.mockRejectedValueOnce(new ServiceException("Start Shop DB and try again."));
        await expect(postgresExtensionService.list("db-1")).rejects.toThrow("Start Shop DB and try again.");

        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.run.mockRejectedValueOnce(new Error("websocket closed"));
        await expect(postgresExtensionService.list("db-1")).rejects.toThrow(
            "Fastploy could not reach PostgreSQL. Check that the database is running.",
        );
    });
});
