import agentRequestService, { AgentRequestRefusedError } from "@/server/compute/agent-request.service";
import { AGENT_PROTOCOL } from "@/shared/agent-protocol/v1/hello";
import { agentRecordedZodModel } from "@/shared/agent-protocol/v1/reports";
import { answer, refuse } from "./answer";

/** Every refusal of a signed request is answered alike, so a caller cannot tell which check failed. */
const SIGNED_REQUEST_REFUSED = "The signed request is refused.";

export type SignedServer = Awaited<ReturnType<typeof agentRequestService.authenticate>>;

export const recorded = () => answer(agentRecordedZodModel.parse({ status: "recorded" }));

/**
 * A session refused as `protocol` does not gate signed requests, which any API instance verifies alone, so the protocol
 * is checked here.
 */
export async function servedServer(request: Request, body: Uint8Array): Promise<SignedServer | Response> {
    let server: SignedServer;
    try {
        server = await agentRequestService.authenticate(request, body);
    } catch (error) {
        if (error instanceof AgentRequestRefusedError) return refuse(401, SIGNED_REQUEST_REFUSED);
        throw error;
    }
    const protocol = server.protocolVersion;
    if (protocol === null || protocol < AGENT_PROTOCOL.min || protocol > AGENT_PROTOCOL.max) {
        return refuse(403, "The control plane does not serve this Agent's protocol. Update the Agent.");
    }
    return server;
}
