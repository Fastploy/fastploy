import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { EnrollmentRefusedError } from "@/server/compute/server-enrollment.utils";
import { assertRegistrationRateLimit } from "@/server/utils/registration-rate-limit.utils";
import { agentEnrollAnswerZodModel, agentEnrollRequestZodModel } from "@/shared/agent-protocol/v1/enroll";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import { answer, bodyWithin, jsonOf, refuse } from "./answer";

/** The hello's facts fit well inside this; anything larger is refused before it is parsed. */
const MAX_ENROLLMENT_BYTES = 16 * 1024;
/** A whole rack behind one NAT can enroll at once. */
const ENROLLMENTS_PER_ADDRESS_PER_MINUTE = 60;

export async function enroll(request: Request): Promise<Response> {
    try {
        await assertRegistrationRateLimit(request, "agent-enroll", ENROLLMENTS_PER_ADDRESS_PER_MINUTE);
    } catch (error) {
        if (!(error instanceof TooManyRequestsException)) throw error;
        return refuse(429, "Too many attempts. Try again in one minute.");
    }
    const body = await bodyWithin(request, MAX_ENROLLMENT_BYTES);
    if (!body) return refuse(413, "The enrollment is larger than 16 KiB.");
    const parsed = agentEnrollRequestZodModel.safeParse(jsonOf(body));
    if (!parsed.success) return refuse(400, "The enrollment request is invalid.");
    try {
        const enrolled = await serverEnrollmentService.enroll(parsed.data, {
            observedAddress: request.headers.get("cf-connecting-ip"),
        });
        return answer(agentEnrollAnswerZodModel.parse(enrolled));
    } catch (error) {
        if (error instanceof EnrollmentRefusedError) return refuse(error.status, error.message);
        throw error;
    }
}
