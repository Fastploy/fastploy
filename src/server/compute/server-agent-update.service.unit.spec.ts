const mocks = vi.hoisted(() => ({
    server: vi.fn(),
    taskOf: vi.fn(),
    nodeUpdate: vi.fn(),
    tasks: vi.fn(),
    task: vi.fn(),
    upsert: vi.fn(),
    finish: vi.fn(),
    artifact: vi.fn(),
}));
vi.mock("../adapters/db.client", () => {
    const client = {
        computeNode: { findUniqueOrThrow: mocks.server, update: mocks.nodeUpdate },
        agentUpdateTask: {
            findMany: mocks.tasks,
            findUnique: mocks.taskOf,
            findFirst: mocks.task,
            upsert: mocks.upsert,
            updateManyAndReturn: mocks.finish,
        },
        $transaction: (work: (transaction: unknown) => Promise<unknown>) => work(client),
    };
    return { default: { client } };
});
vi.mock("../platform/platform-artifact.service", () => ({
    default: { readArtifact: mocks.artifact },
}));

import service from "./server-agent-update.service";

beforeEach(() => {
    vi.resetAllMocks();
    mocks.tasks.mockResolvedValue([]);
    mocks.artifact.mockResolvedValue({
        artifact: { component: "compute", architecture: "arm64", version: "0.63.0", sha256: "a".repeat(64), size: 9 },
    });
});

describe("a Server's Agent update", () => {
    it("queues the release's Agent binary for the Server's architecture, once", async () => {
        mocks.server.mockResolvedValue({ architecture: "arm64" });
        await service.queueFor("b-id", "0.63.0");
        expect(mocks.artifact).toHaveBeenCalledWith("0.63.0", "compute", "arm64");
        expect(mocks.upsert).toHaveBeenCalledWith({
            where: {
                nodeId_platformVersion_component: { nodeId: "b-id", platformVersion: "0.63.0", component: "agent" },
            },
            create: {
                nodeId: "b-id",
                platformVersion: "0.63.0",
                component: "agent",
                architecture: "arm64",
                version: "0.63.0",
                sha256: "a".repeat(64),
                size: 9,
            },
            update: {},
        });
    });

    it("answers the Server's update to the release as it stands", async () => {
        mocks.taskOf.mockResolvedValue({ status: "ROLLED_BACK", version: "0.63.0", lastError: "did not confirm" });
        expect(await service.taskFor("b-id", "0.63.0")).toEqual({
            status: "ROLLED_BACK",
            version: "0.63.0",
            lastError: "did not confirm",
        });
        expect(mocks.taskOf).toHaveBeenCalledWith({
            where: {
                nodeId_platformVersion_component: { nodeId: "b-id", platformVersion: "0.63.0", component: "agent" },
            },
            select: { status: true, version: true, lastError: true },
        });
    });

    it("sends the Server's oldest pending task", async () => {
        mocks.task.mockResolvedValue({ id: "task-1" });
        expect(await service.pendingFor("a-id")).toEqual({ id: "task-1" });
        expect(mocks.task).toHaveBeenCalledWith({
            where: { nodeId: "a-id", component: "agent", status: "PENDING" },
            orderBy: { createdAt: "asc" },
        });
    });

    it.each([
        ["SUCCEEDED", null, "SUCCEEDED", null],
        ["FAILED", "refused", "FAILED", "refused"],
        ["ROLLED_BACK", "did not confirm", "ROLLED_BACK", "did not confirm"],
    ] as const)("records an item that ended %s on its pending task", async (outcome, error, status, lastError) => {
        mocks.finish.mockResolvedValue([{ version: "0.63.0" }]);
        await service.record("a-id", "task-1", outcome, error);
        expect(mocks.finish).toHaveBeenCalledWith({
            where: { id: "task-1", nodeId: "a-id", component: "agent", status: "PENDING" },
            data: { status, lastError },
            select: { version: true },
        });
        if (outcome === "SUCCEEDED") {
            expect(mocks.nodeUpdate).toHaveBeenCalledWith({ where: { id: "a-id" }, data: { agentVersion: "0.63.0" } });
        } else {
            expect(mocks.nodeUpdate).not.toHaveBeenCalled();
        }
    });

    it("changes nothing for a task that is no longer pending", async () => {
        mocks.finish.mockResolvedValue([]);
        await service.record("a-id", "task-1", "SUCCEEDED", null);
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
    });

    it("records the version an updated Agent confirms over HTTPS", async () => {
        await service.recordInstalled("a-id", "0.63.0");
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({ where: { id: "a-id" }, data: { agentVersion: "0.63.0" } });
    });
});
