const mocks = vi.hoisted(() => ({
    findOperation: vi.fn(),
    claim: vi.fn(),
    transaction: vi.fn(),
    stopApp: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            stackLifecycleOperation: { findUnique: mocks.findOperation, updateMany: mocks.claim, update: vi.fn() },
            stack: { update: vi.fn() },
            $transaction: mocks.transaction,
        },
    },
}));
vi.mock("../apps/app.service", () => ({ default: { getExtendedById: vi.fn(async (id: string) => ({ id })) } }));
vi.mock("../apps/app-deletion.service", () => ({ default: { deleteById: vi.fn() } }));
vi.mock("../deployments/deployment.service", () => ({ default: { stopApp: mocks.stopApp } }));
vi.mock("../runtime/net-config.service", () => ({ default: { publishForEnvironment: vi.fn() } }));

import { CryptoUtils } from "../utils/crypto.utils";
import { tryWithSessionLock } from "../utils/pg-lock.utils";
import stackLifecycleService from "./stack-lifecycle.service";

describe("StackLifecycleService.run", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    it("logs an operation whose lock it could not take, so a detached run never ends the worker", async () => {
        vi.mocked(tryWithSessionLock).mockRejectedValueOnce(new Error("timeout exceeded when trying to connect"));

        await expect(stackLifecycleService.run("operation-1")).resolves.toBeUndefined();

        expect(console.error).toHaveBeenCalledWith(
            "[StackLifecycle] Stack operation operation-1 did not run; the next reconcile retries it.",
            new Error("timeout exceeded when trying to connect"),
        );
    });

    it("stops before the next layer once its lock is lost, and records nothing of how it ends", async () => {
        const lost = new AbortController();
        lost.abort(new Error("terminated"));
        vi.mocked(tryWithSessionLock).mockImplementationOnce(async (_key, work) => ({
            held: true,
            value: await work(lost.signal),
        }));
        mocks.findOperation.mockResolvedValue({
            id: "operation-2",
            type: "STOP",
            stack: {
                id: "stack-1",
                projectId: "project-1",
                drafts: [],
                releases: [
                    {
                        encryptedSpec: CryptoUtils.encrypt(
                            JSON.stringify({ services: [{ name: "web", dependsOn: [] }] }),
                        ),
                    },
                ],
                members: [{ serviceName: "web", appId: "app-web" }],
                deployments: [],
            },
        });
        mocks.claim.mockResolvedValue({ count: 1 });

        await stackLifecycleService.run("operation-2");

        expect(mocks.stopApp).not.toHaveBeenCalled();
        expect(mocks.transaction).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
            "[StackLifecycle] Stack operation operation-2 did not run; the next reconcile retries it.",
            new Error("terminated"),
        );
    });
});
