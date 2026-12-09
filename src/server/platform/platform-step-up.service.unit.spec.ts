const mocks = vi.hoisted(() => ({
    count: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    verifyTOTP: vi.fn(),
    sessionCount: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            platformAuditEvent: { count: mocks.count, create: mocks.create },
            session: { updateMany: mocks.updateMany, count: mocks.sessionCount },
        },
    },
}));
vi.mock("@/server/auth/better-auth", () => ({ auth: { api: { verifyTOTP: mocks.verifyTOTP } } }));

import type { OperatorChange } from "@/shared/model/operator-change.model";
import platformStepUpService from "./platform-step-up.service";

const change: OperatorChange = { action: "setUserBan", target: "user-2" };

const session = {
    userId: "owner-1",
    email: "owner@example.com",
    name: "Owner",
    role: "platform_owner",
    twoFactorEnabled: true,
    sessionId: "session-1",
} as const;

describe("PlatformStepUpService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.count.mockResolvedValue(0);
        mocks.create.mockResolvedValue({});
        mocks.updateMany.mockResolvedValue({ count: 1 });
        mocks.verifyTOTP.mockResolvedValue({ status: true });
    });

    it("issues a short-lived hashed grant and never audits the TOTP code", async () => {
        const headers = new Headers({ cookie: "better-auth.session_token=token" });
        const grant = await platformStepUpService.issue(session, "123456", change, headers, {
            ipAddress: "127.0.0.1",
        });

        expect(grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(mocks.verifyTOTP).toHaveBeenCalledWith({ body: { code: "123456", trustDevice: false }, headers });
        expect(JSON.stringify(mocks.create.mock.calls)).not.toContain("123456");
        expect(JSON.stringify(mocks.updateMany.mock.calls)).not.toContain(grant);
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({ id: session.sessionId, userId: session.userId }),
            data: expect.objectContaining({ operatorStepUpHash: expect.stringMatching(/^[a-f0-9]{64}$/) }),
        });
        expect(mocks.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                action: "operator.step_up",
                outcome: "SUCCESS",
                metadata: { change: "setUserBan", target: "user-2" },
            }),
        });
    });

    it("binds a grant to its change: it spends only on the same action and target", async () => {
        const grant = await platformStepUpService.issue(session, "123456", change, new Headers(), {});
        const issued = mocks.updateMany.mock.calls[0][0].data.operatorStepUpHash;
        const hashSpentFor = async (spent: OperatorChange) => {
            await platformStepUpService.spend(session, grant, spent, {});
            return mocks.updateMany.mock.calls.at(-1)?.[0].where.operatorStepUpHash;
        };
        expect(await hashSpentFor(change)).toBe(issued);
        expect(await hashSpentFor({ action: "deleteUserAccount", target: "user-2" })).not.toBe(issued);
        expect(await hashSpentFor({ action: "setUserBan", target: "user-3" })).not.toBe(issued);
    });

    it("rate-limits failed step-up attempts", async () => {
        mocks.count.mockResolvedValue(5);
        await expect(platformStepUpService.issue(session, "123456", change, new Headers(), {})).rejects.toThrow(
            "Too many verification attempts",
        );
        expect(mocks.verifyTOTP).not.toHaveBeenCalled();
    });

    it("records an invalid attempt without credential material", async () => {
        mocks.verifyTOTP.mockRejectedValue(new Error("invalid"));
        await expect(platformStepUpService.issue(session, "000000", change, new Headers(), {})).rejects.toThrow(
            "That code didn't work",
        );
        expect(JSON.stringify(mocks.create.mock.calls)).not.toContain("000000");
        expect(mocks.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ action: "operator.step_up", outcome: "DENIED" }),
        });
    });

    it("spends a grant once without storing the bearer value", async () => {
        const context = { ipAddress: "127.0.0.1" };
        const grant = "A".repeat(43);
        await expect(platformStepUpService.spend(session, grant, change, context)).resolves.toBeUndefined();
        expect(JSON.stringify(mocks.updateMany.mock.calls)).not.toContain(grant);
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({ operatorStepUpHash: expect.stringMatching(/^[a-f0-9]{64}$/) }),
            data: { operatorStepUpExpiresAt: null, operatorStepUpHash: null },
        });
    });

    it("rejects an expired or replayed grant and audits the denial", async () => {
        mocks.updateMany.mockResolvedValue({ count: 0 });
        await expect(platformStepUpService.spend(session, "A".repeat(43), change, {})).rejects.toThrow(
            "Your verification expired",
        );
        expect(mocks.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ action: "operator.step_up.consume", outcome: "DENIED" }),
        });
    });

    it("spends a grant in the change's own transaction", async () => {
        const transaction = { session: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
        await platformStepUpService.spend(session, "A".repeat(43), change, {}, transaction as never);
        expect(transaction.session.updateMany).toHaveBeenCalledOnce();
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("tells whether an unspent grant is still held", async () => {
        mocks.sessionCount.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
        expect(await platformStepUpService.isActive(session, "A".repeat(43), change)).toBe(true);
        expect(await platformStepUpService.isActive(session, "A".repeat(43), change)).toBe(false);
        expect(await platformStepUpService.isActive(session, undefined, change)).toBe(false);
        expect(mocks.sessionCount).toHaveBeenCalledTimes(2);
        expect(mocks.sessionCount).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: session.sessionId,
                operatorStepUpHash: expect.stringMatching(/^[a-f0-9]{64}$/),
                operatorStepUpExpiresAt: { gt: expect.any(Date) },
            }),
        });
    });
});
