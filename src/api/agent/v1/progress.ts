import { EnrollmentRefusedError } from "@/server/compute/server-enrollment.utils";
import serverInstallProgressService from "@/server/compute/server-install-progress.service";
import { assertRegistrationRateLimit } from "@/server/utils/registration-rate-limit.utils";
import { type AgentProgress, agentProgressZodModel } from "@/shared/agent-protocol/v1/enroll";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import { bodyWithin, jsonOf, refuse } from "./answer";
import { recorded, servedServer } from "./signed";

/** A detail of 4,000 characters, each up to three bytes of UTF-8 and some escaped in JSON, with the rest, fits well. */
const MAX_PROGRESS_BYTES = 16 * 1024;
/** An installer reports each step about twice. */
const PROGRESS_PER_ADDRESS_PER_MINUTE = 120;

export const bearerSetupCode = (request: Request) =>
    /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];

export async function withinAttempts(request: Request, scope: string, perMinute: number) {
    try {
        await assertRegistrationRateLimit(request, scope, perMinute);
        return true;
    } catch (error) {
        if (!(error instanceof TooManyRequestsException)) throw error;
        return false;
    }
}

/** Before it enrolled, the installer uses its setup code and may report only `preflight` and `enroll`. */
export async function progress(request: Request): Promise<Response> {
    const setupCode = bearerSetupCode(request);
    if (setupCode && !(await withinAttempts(request, "agent-progress", PROGRESS_PER_ADDRESS_PER_MINUTE))) {
        return refuse(429, "Too many attempts. Try again in one minute.");
    }
    const body = await bodyWithin(request, MAX_PROGRESS_BYTES);
    if (!body) return refuse(413, "The progress report is larger than 16 KiB.");
    let record: (progress: AgentProgress) => Promise<void>;
    if (setupCode) {
        record = (progress) => serverInstallProgressService.recordBySetupCode(setupCode, progress);
    } else {
        // Nothing is read from the body before its signature verifies.
        const server = await servedServer(request, body);
        if (server instanceof Response) return server;
        record = (progress) => serverInstallProgressService.recordForServer(server.id, progress);
    }
    const parsed = agentProgressZodModel.safeParse(jsonOf(body));
    if (!parsed.success) return refuse(400, "The progress report is invalid.");
    try {
        await record(parsed.data);
    } catch (error) {
        if (error instanceof EnrollmentRefusedError) return refuse(error.status, error.message);
        throw error;
    }
    return recorded();
}
