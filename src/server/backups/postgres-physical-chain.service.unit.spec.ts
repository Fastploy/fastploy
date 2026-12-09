const mocks = vi.hoisted(() => ({ findArtifact: vi.fn() }));
vi.mock("../adapters/db.client", () => ({
    default: { client: { backupArtifact: { findFirst: mocks.findArtifact } } },
}));

import postgresPhysicalChainService from "./postgres-physical-chain.service";

type Artifact = Record<string, unknown> & { id: string };

const artifact = (id: string, overrides: Record<string, unknown> = {}): Artifact => ({
    id,
    kind: "POSTGRES_PHYSICAL_INCREMENTAL",
    objectKey: `objects/${id}`,
    completedAt: new Date("2026-09-01T00:00:00Z"),
    timelineId: 1,
    walEnd: "0/3000000",
    codec: "ZSTD",
    parentArtifactId: null,
    run: { policyId: "policy-1", organizationId: "organization-1", status: "COMPLETED" },
    ...overrides,
});

function store(...artifacts: Artifact[]) {
    const byId = new Map(artifacts.map((entry) => [entry.id, entry]));
    mocks.findArtifact.mockImplementation(async ({ where }: { where: { id: string } }) => byId.get(where.id) ?? null);
}

describe("PostgresPhysicalChainService.resolve", () => {
    beforeEach(() => {
        mocks.findArtifact.mockReset();
    });

    it("returns the chain from its Full Backup to the requested incremental", async () => {
        store(
            artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", codec: "NONE" }),
            artifact("incremental-1", { parentArtifactId: "full" }),
            artifact("incremental-2", { parentArtifactId: "incremental-1" }),
        );

        const chain = await postgresPhysicalChainService.resolve("organization-1", "incremental-2");

        expect(chain.map(({ id }) => id)).toEqual(["full", "incremental-1", "incremental-2"]);
        expect(mocks.findArtifact).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "incremental-2",
                    deletedAt: null,
                    run: { organizationId: "organization-1", status: "COMPLETED" },
                }),
            }),
        );
    });

    it.each([
        ["is missing", null],
        ["has no object", artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", objectKey: null })],
        ["is not completed", artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", completedAt: null })],
        ["has no timeline", artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", timelineId: null })],
        ["has no WAL end", artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", walEnd: null })],
        ["has no codec", artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", codec: null })],
        ["has an unknown codec", artifact("full", { kind: "POSTGRES_PHYSICAL_FULL", codec: "GZIP" })],
    ])("rejects a recovery point that %s", async (_, entry) => {
        if (entry) store(entry);
        else store();

        await expect(postgresPhysicalChainService.resolve("organization-1", "full")).rejects.toThrow(
            "This Backup is incomplete and can't be restored.",
        );
    });

    it("rejects a chain that loops back on itself", async () => {
        store(artifact("a", { parentArtifactId: "b" }), artifact("b", { parentArtifactId: "a" }));

        await expect(postgresPhysicalChainService.resolve("organization-1", "a")).rejects.toThrow(
            "This Backup is incomplete and can't be restored.",
        );
    });

    it("rejects a chain longer than 100 recovery points", async () => {
        store(...Array.from({ length: 101 }, (_, index) => artifact(`${index}`, { parentArtifactId: `${index + 1}` })));

        await expect(postgresPhysicalChainService.resolve("organization-1", "0")).rejects.toThrow(
            "This Backup is incomplete and can't be restored.",
        );
        expect(mocks.findArtifact).toHaveBeenCalledTimes(100);
    });

    it("rejects a chain that crosses Backup policies", async () => {
        store(
            artifact("full", {
                kind: "POSTGRES_PHYSICAL_FULL",
                run: { policyId: "policy-2", organizationId: "organization-1", status: "COMPLETED" },
            }),
            artifact("incremental", { parentArtifactId: "full" }),
        );

        await expect(postgresPhysicalChainService.resolve("organization-1", "incremental")).rejects.toThrow(
            "This Backup is incomplete and can't be restored.",
        );
    });

    it("rejects a chain that does not start with a Full Backup", async () => {
        store(artifact("incremental"));

        await expect(postgresPhysicalChainService.resolve("organization-1", "incremental")).rejects.toThrow(
            "This Backup is incomplete and can't be restored.",
        );
    });

    it("rejects a Full Backup in the middle of the chain", async () => {
        store(
            artifact("full-1", { kind: "POSTGRES_PHYSICAL_FULL" }),
            artifact("full-2", { kind: "POSTGRES_PHYSICAL_FULL", parentArtifactId: "full-1" }),
        );

        await expect(postgresPhysicalChainService.resolve("organization-1", "full-2")).rejects.toThrow(
            "This Backup is incomplete and can't be restored.",
        );
    });
});
