import agentWorkService from "@/server/compute/agent-work.service";
import { agentWorkListZodModel } from "@/shared/agent-protocol/v1";
import { answer, bodyWithin, refuse } from "./answer";
import { servedServer } from "./signed";

export async function pendingWork(request: Request): Promise<Response> {
    const body = await bodyWithin(request, 0);
    if (!body) return refuse(413, "A request for work has no body.");
    const server = await servedServer(request, body);
    if (server instanceof Response) return server;
    return answer(agentWorkListZodModel.parse({ work: await agentWorkService.pending(server.id) }));
}
