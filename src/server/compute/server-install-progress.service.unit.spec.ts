import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    findNode: vi.fn(),
    updateNodes: vi.fn(),
    updateComputes: vi.fn(),
    transaction: vi.fn(),
    upsertInstallation: vi.fn(),
    upsertStep: vi.fn(),
    publish: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            computeNode: { findUnique: mocks.findNode, updateMany: mocks.updateNodes },
            compute: { updateMany: mocks.updateComputes },
            $transaction: mocks.transaction,
        },
    },
}));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));

import serverInstallProgressService from "./server-install-progress.service";

const uniqueViolation = () =>
    new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "7" });
const progress = { step: "session", state: "RUNNING", detail: null } as const;
const transactionClient = {
    serverInstallation: { upsert: mocks.upsertInstallation },
    serverInstallStep: { upsert: mocks.upsertStep },
};

describe("server install progress", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findNode.mockResolvedValue({ computeId: "compute-1", enrollmentTokenId: "code-1" });
        mocks.transaction.mockImplementation((write: (client: typeof transactionClient) => Promise<unknown>) =>
            write(transactionClient),
        );
    });

    it("writes the report again when another report created the installation or step at the same moment", async () => {
        mocks.transaction.mockRejectedValueOnce(uniqueViolation());

        await serverInstallProgressService.recordForServer("server-1", progress);

        expect(mocks.transaction).toHaveBeenCalledTimes(2);
        expect(mocks.upsertStep).toHaveBeenCalledWith(
            expect.objectContaining({ where: { setupCodeId_step: { setupCodeId: "code-1", step: "session" } } }),
        );
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "compute", id: "compute-1" });
    });

    it("makes an installed Server take work, and its Compute ready, only once its install succeeded", async () => {
        await serverInstallProgressService.recordForServer("server-1", { ...progress, step: "installed" });
        expect(mocks.updateNodes).not.toHaveBeenCalled();

        await serverInstallProgressService.recordForServer("server-1", {
            step: "installed",
            state: "SUCCEEDED",
            detail: null,
        });
        expect(mocks.updateNodes).toHaveBeenCalledWith({
            where: { id: "server-1", status: "ENROLLING" },
            data: { status: "ACTIVE" },
        });
        expect(mocks.updateComputes).toHaveBeenCalledWith({
            where: { id: "compute-1", status: "CONNECTING" },
            data: { status: "READY" },
        });
    });

    it("tries once more only, and never after another error", async () => {
        mocks.transaction.mockRejectedValueOnce(uniqueViolation()).mockRejectedValueOnce(uniqueViolation());
        await expect(serverInstallProgressService.recordForServer("server-1", progress)).rejects.toThrow(
            "Unique constraint failed",
        );
        expect(mocks.transaction).toHaveBeenCalledTimes(2);

        mocks.transaction.mockReset().mockRejectedValueOnce(new Error("connection lost"));
        await expect(serverInstallProgressService.recordForServer("server-1", progress)).rejects.toThrow(
            "connection lost",
        );
        expect(mocks.transaction).toHaveBeenCalledTimes(1);
        expect(mocks.publish).not.toHaveBeenCalled();
    });
});
