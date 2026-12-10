import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    findNode: vi.fn(),
    activate: vi.fn(),
    transaction: vi.fn(),
    upsertInstallation: vi.fn(),
    upsertStep: vi.fn(),
    publish: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            computeNode: { findUnique: mocks.findNode },
            $transaction: mocks.transaction,
        },
    },
}));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("./server-activation.service", () => ({ default: { activate: mocks.activate } }));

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

    it("activates the Server from its last step, once that is stored", async () => {
        await serverInstallProgressService.recordForServer("server-1", progress);
        expect(mocks.activate).not.toHaveBeenCalled();

        mocks.activate.mockImplementation(() => expect(mocks.upsertStep).toHaveBeenCalledTimes(2));
        const installed = { step: "installed", state: "SUCCEEDED", detail: null } as const;
        await serverInstallProgressService.recordForServer("server-1", installed);
        expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("server-1");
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
