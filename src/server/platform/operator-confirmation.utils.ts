import platformStepUpService, { type OperatorConfirmation } from "@/server/platform/platform-step-up.service";
import type { OperatorChange } from "@/shared/model/operator-change.model";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { CLEARED_STEP_UP_COOKIE, OPERATOR_STEP_UP_COOKIE } from "./operator-step-up-cookie.utils";
import { requestContext } from "./platform-request.utils";

const GRANT_FORMAT = /^[A-Za-z0-9_-]{43}$/;

type StepUpCookies = { headers: Headers; clear: (setCookie: string) => void | Promise<void> };

function readGrant(headers: Headers) {
    const pairs = (headers.get("cookie") ?? "").split(";").map((pair) => pair.split("="));
    const grant = pairs
        .find(([name]) => name?.trim() === OPERATOR_STEP_UP_COOKIE)
        ?.slice(1)
        .join("=")
        .trim();
    return grant && GRANT_FORMAT.test(grant) ? grant : undefined;
}

/**
 * Read from the request itself, so every API route uses it. The change spends it once valid, and only then is the
 * cookie cleared. A grant issued for another change does not spend.
 */
export async function operatorConfirmation(
    session: PlatformSession,
    change: OperatorChange,
    cookies: StepUpCookies,
): Promise<OperatorConfirmation> {
    const request = requestContext(cookies.headers);
    return {
        request,
        spend: async (database) => {
            const grant = readGrant(cookies.headers);
            if (!grant) throw new ServiceException("Your verification expired. Verify again.");
            await platformStepUpService.spend(session, grant, change, request, database);
            await cookies.clear(CLEARED_STEP_UP_COOKIE);
        },
    };
}

/** Such as one a refusal left. */
export async function hasActiveConfirmation(session: PlatformSession, change: OperatorChange, headers: Headers) {
    return platformStepUpService.isActive(session, readGrant(headers), change);
}
