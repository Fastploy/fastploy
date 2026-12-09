const mocks = vi.hoisted(() => ({ clear: vi.fn(), spend: vi.fn(), isActive: vi.fn() }));
vi.mock("@/server/platform/platform-step-up.service", () => ({
    default: { spend: mocks.spend, isActive: mocks.isActive },
}));

import type { OperatorChange } from "@/shared/model/operator-change.model";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { hasActiveConfirmation, operatorConfirmation } from "./operator-confirmation.utils";
import { CLEARED_STEP_UP_COOKIE } from "./operator-step-up-cookie.utils";

const session = { userId: "operator", sessionId: "session-1" } as PlatformSession;
const change: OperatorChange = { action: "setUserBan", target: "user-2" };
const grant = "g".repeat(43);

/** A request's cookies and context as a route hands them over. */
const stepUp = (cookie = `other=1; fastploy.operator.step-up= ${grant} `) => ({
    headers: new Headers({ cookie, "cf-connecting-ip": "192.0.2.1", "user-agent": "vitest" }),
    clear: mocks.clear,
});

beforeEach(() => vi.resetAllMocks());

describe("operatorConfirmation", () => {
    it("reads the request but spends nothing until the change spends it", async () => {
        const confirmation = await operatorConfirmation(session, change, stepUp());
        expect(confirmation.request).toEqual(expect.objectContaining({ userAgent: "vitest" }));
        expect(mocks.spend).not.toHaveBeenCalled();
        expect(mocks.clear).not.toHaveBeenCalled();
    });

    it("spends the grant for its change, in the change's transaction, then clears the cookie", async () => {
        const transaction = { session: {} };
        await (await operatorConfirmation(session, change, stepUp())).spend(transaction as never);
        expect(mocks.spend).toHaveBeenCalledWith(session, grant, change, expect.any(Object), transaction);
        expect(mocks.clear).toHaveBeenCalledWith(CLEARED_STEP_UP_COOKIE);
        expect(mocks.spend.mock.invocationCallOrder[0]).toBeLessThan(mocks.clear.mock.invocationCallOrder[0] ?? 0);
        expect(CLEARED_STEP_UP_COOKIE).toBe(
            "fastploy.operator.step-up=; Path=/api/app/operator; Max-Age=0; HttpOnly; Secure; SameSite=Strict",
        );
    });

    it.each(["", "fastploy.operator.step-up=short", `fastploy.operator.step-up=${"g".repeat(42)}!`])(
        "refuses a missing or malformed grant (%o) without asking the database",
        async (cookie) => {
            await expect((await operatorConfirmation(session, change, stepUp(cookie))).spend()).rejects.toThrow(
                new ServiceException("Your verification expired. Verify again."),
            );
            expect(mocks.spend).not.toHaveBeenCalled();
        },
    );

    it("keeps the cookie when the grant doesn't spend", async () => {
        mocks.spend.mockRejectedValue(new ServiceException("Your verification expired. Verify again."));
        await expect((await operatorConfirmation(session, change, stepUp())).spend()).rejects.toThrow(
            "Your verification",
        );
        expect(mocks.clear).not.toHaveBeenCalled();
    });
});

describe("hasActiveConfirmation", () => {
    it("asks whether the grant is unspent for this very change", async () => {
        mocks.isActive.mockResolvedValue(true);
        expect(await hasActiveConfirmation(session, change, stepUp().headers)).toBe(true);
        expect(mocks.isActive).toHaveBeenCalledWith(session, grant, change);
        await hasActiveConfirmation(session, change, stepUp("fastploy.operator.step-up=malformed").headers);
        expect(mocks.isActive).toHaveBeenLastCalledWith(session, undefined, change);
    });
});
