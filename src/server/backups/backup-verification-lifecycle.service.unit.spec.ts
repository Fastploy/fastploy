import { nodeWorkSignal } from "../signals/node-work.signal";

const mocks = vi.hoisted(() => ({
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    claim: vi.fn(),
    createDeletion: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: (fn: (tx: unknown) => unknown) =>
                fn({
                    backupVerification: { updateMany: mocks.claim },
                    volumeDeletion: { create: mocks.createDeletion },
                }),
            backupVerification: {
                findUnique: mocks.findUnique,
                findFirst: mocks.findFirst,
                findMany: mocks.findMany,
                updateMany: mocks.updateMany,
            },
        },
    },
}));

import backupVerificationLifecycleService from "./backup-verification-lifecycle.service";

const GIB = 1024 ** 3;
const OPEN = ["PENDING", "RUNNING"];

const testRestore = (fields: Record<string, unknown> = {}) => ({
    status: "COMPLETED",
    volumeHandle: "throwaway-1",
    serverId: "server-1",
    volumeBytes: BigInt(2 * GIB),
    ...fields,
});

describe("a Test restore's end", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.claim.mockResolvedValue({ count: 1 });
        mocks.updateMany.mockResolvedValue({ count: 1 });
    });

    it("queues its throwaway Volume's deletion on its Server once, and sends the Server its work", async () => {
        mocks.findUnique.mockResolvedValue(testRestore());

        await backupVerificationLifecycleService.release("verification-1");

        expect(mocks.claim).toHaveBeenCalledWith({
            where: { id: "verification-1", volumeHandle: "throwaway-1", status: { notIn: OPEN } },
            data: { volumeHandle: null },
        });
        expect(mocks.createDeletion).toHaveBeenCalledExactlyOnceWith({
            data: { handle: "throwaway-1", serverId: "server-1", sizeBytes: BigInt(2 * GIB) },
        });
        expect(nodeWorkSignal.publish).toHaveBeenCalledWith({ nodeId: "server-1" });
    });

    it.each([
        ["still running", testRestore({ status: "RUNNING" })],
        ["still making its Volume", testRestore({ status: "PENDING" })],
        ["whose throwaway Volume went already", testRestore({ volumeHandle: null })],
        ["gone", null],
    ])("keeps the throwaway Volume of a Test restore %s", async (_, verification) => {
        mocks.findUnique.mockResolvedValue(verification);

        await backupVerificationLifecycleService.release("verification-1");

        expect(mocks.claim).not.toHaveBeenCalled();
        expect(mocks.createDeletion).not.toHaveBeenCalled();
        expect(nodeWorkSignal.publish).not.toHaveBeenCalled();
    });

    it("queues nothing when another release claimed it first, or its Server was removed", async () => {
        mocks.findUnique.mockResolvedValue(testRestore());
        mocks.claim.mockResolvedValueOnce({ count: 0 });
        await backupVerificationLifecycleService.release("verification-1");

        mocks.findUnique.mockResolvedValue(testRestore({ serverId: null }));
        await backupVerificationLifecycleService.release("verification-1");

        expect(mocks.claim).toHaveBeenCalledTimes(2);
        expect(mocks.createDeletion).not.toHaveBeenCalled();
        expect(nodeWorkSignal.publish).not.toHaveBeenCalled();
    });

    it("fails only a Test restore still open, then lets its throwaway Volume go", async () => {
        mocks.findUnique.mockResolvedValue(testRestore({ status: "FAILED" }));

        mocks.findFirst.mockResolvedValue(null);
        await expect(
            backupVerificationLifecycleService.fail(
                { id: "verification-1", volumeHandle: "throwaway-1" },
                "VOLUME_IMAGE_FAILED",
                "No room.",
            ),
        ).resolves.toBe(true);

        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { id: "verification-1", volumeHandle: "throwaway-1", status: { in: OPEN } },
            data: {
                activeKey: null,
                errorCode: "VOLUME_IMAGE_FAILED",
                errorMessage: "No room.",
                finishedAt: expect.any(Date),
                status: "FAILED",
            },
        });
        expect(mocks.createDeletion).toHaveBeenCalledOnce();
    });

    it("cancels only a Test restore still open, then lets its throwaway Volume go", async () => {
        mocks.findUnique.mockResolvedValue(testRestore({ status: "CANCELLED" }));

        await backupVerificationLifecycleService.cancel("verification-1");

        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { id: "verification-1", status: { in: OPEN } },
            data: {
                activeKey: null,
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Cancelled.",
                finishedAt: expect.any(Date),
                status: "CANCELLED",
            },
        });
        expect(mocks.createDeletion).toHaveBeenCalledOnce();
    });

    it("lets go of every throwaway Volume an ended Test restore still holds, on the worker's tick", async () => {
        mocks.findMany.mockResolvedValue([{ id: "verification-1" }, { id: "verification-2" }]);
        mocks.findUnique.mockImplementation(async ({ where }) =>
            testRestore({ volumeHandle: `throwaway-${where.id.at(-1)}` }),
        );

        await backupVerificationLifecycleService.releaseEnded();

        expect(mocks.findMany).toHaveBeenCalledWith({
            where: { volumeHandle: { not: null }, status: { notIn: OPEN } },
            select: { id: true },
        });
        expect(mocks.createDeletion.mock.calls.map(([{ data }]) => data.handle).sort()).toEqual([
            "throwaway-1",
            "throwaway-2",
        ]);
    });
});
