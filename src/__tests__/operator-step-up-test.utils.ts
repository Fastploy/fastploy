import { auth } from "@/server/auth/better-auth";
import platformStepUpService, { type OperatorConfirmation } from "@/server/platform/platform-step-up.service";
import type { OperatorChange } from "@/shared/model/operator-change.model";
import type { PlatformSession } from "@/shared/model/platform-session.model";

/**
 * A real two-factor confirmation for one change, issued as the step-up route issues it (the authenticator code
 * is accepted), that spends through the step-up service against the test database. Pass `spentFor` to spend it
 * on a different change than it was issued for.
 */
export async function issuedConfirmation(
    session: PlatformSession,
    change: OperatorChange,
    spentFor: OperatorChange = change,
): Promise<OperatorConfirmation & { isActive: () => Promise<boolean> }> {
    vi.spyOn(auth.api, "verifyTOTP").mockResolvedValueOnce({ status: true } as never);
    const grant = await platformStepUpService.issue(session, "123456", change, new Headers(), {});
    return {
        request: { ipAddress: "127.0.0.1" },
        spend: (database) => platformStepUpService.spend(session, grant, spentFor, {}, database),
        isActive: () => platformStepUpService.isActive(session, grant, change),
    };
}
