import * as z from "zod";
import agentSessionService, {
    AgentSessionRefusal,
    AgentSessionRefusedError,
} from "@/server/compute/agent-session.service";
import { hasGatewayAuthorization } from "@/server/compute/gateway-key.utils";
import { idZodModel, signatureZodModel } from "@/shared/agent-protocol/v1/formats";
import { AGENT_PROTOCOL, agentRefusalZodModel, agentWelcomeZodModel } from "@/shared/agent-protocol/v1/hello";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import { answer, bodyWithin, jsonOf, refuse } from "./answer";

/** The hello is at most 16 KiB, so its base64url is at most 21,846 characters; the rest is small. */
const MAX_OPEN_BYTES = 24 * 1024;
const MAX_REPORT_BYTES = 1024 * 1024;

/** What the gateway sends once it has checked the challenge (agent/internal/gateway/sessions.go, openRequest). */
const openSessionZodModel = z.strictObject({
    sessionId: idZodModel,
    gateway: idZodModel,
    gatewayUrl: z.string().min(1).max(256),
    serverId: idZodModel,
    challenge: z.string().max(75),
    hello: z.string().max(21_846),
    signature: signatureZodModel,
    /** The address the gateway saw (CF-Connecting-IP), kept only when it is an IP address. */
    address: z.string().max(64).nullable(),
});

const reportZodModel = z.strictObject({
    gateway: idZodModel,
    live: z.array(idZodModel).max(20_000),
    ended: z.array(idZodModel).max(20_000),
});

/** A gateway whose own URL the API refuses is misconfigured, which the Agent cannot see, so that refusal is logged. */
async function openSession(request: Request): Promise<Response> {
    const body = await bodyWithin(request, MAX_OPEN_BYTES);
    if (!body) return refuse(413, "The session request is too large.");
    const parsed = openSessionZodModel.safeParse(jsonOf(body));
    if (!parsed.success) return refuse(400, "The session request is invalid.");
    try {
        const { welcome, replaced } = await agentSessionService.open(parsed.data);
        return answer({ welcome: agentWelcomeZodModel.parse(welcome), replaced });
    } catch (error) {
        if (error instanceof AgentSessionRefusal) {
            return answer(agentRefusalZodModel.parse({ refused: error.refused, protocol: AGENT_PROTOCOL }), 403);
        }
        if (error instanceof AgentSessionRefusedError) {
            if (error.reason === "gateway") {
                console.error(
                    `[Agent gateway] A gateway names an instance URL the API refuses: ${parsed.data.gatewayUrl}`,
                );
            }
            return refuse(401, error.message);
        }
        if (error instanceof TooManyRequestsException)
            return refuse(429, "Too many sessions. Try again in one minute.");
        throw error;
    }
}

async function reportSessions(request: Request): Promise<Response> {
    const body = await bodyWithin(request, MAX_REPORT_BYTES);
    if (!body) return refuse(413, "The report is too large.");
    const parsed = reportZodModel.safeParse(jsonOf(body));
    if (!parsed.success) return refuse(400, "The report is invalid.");
    const { gateway, live, ended } = parsed.data;
    return answer(await agentSessionService.report(gateway, live, ended));
}

type Handler = (request: Request) => Promise<Response>;

const ROUTES: Record<string, Handler> = {
    "POST /internal/agent/v1/sessions": openSession,
    "POST /internal/agent/v1/sessions/report": reportSessions,
};

/**
 * Without the gateway key the routes do not exist (404); the gateway never passes `/internal/` on from its public
 * listener.
 */
export async function handleGatewayRequest(request: Request): Promise<Response> {
    if (!hasGatewayAuthorization(request)) return refuse(404, "Not found.");
    const path = new URL(request.url).pathname;
    const handler = ROUTES[`${request.method} ${path}`];
    if (!handler) return refuse(404, "Not found.");
    try {
        return await handler(request);
    } catch (error) {
        console.error(`[Agent gateway] ${request.method} ${path} failed`, error);
        return refuse(500, "The control plane could not answer. Try again.");
    }
}
