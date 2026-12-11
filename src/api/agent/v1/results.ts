import * as z from "zod";
import agentWorkService from "@/server/compute/agent-work.service";
import { idZodModel } from "@/shared/agent-protocol/v1/formats";
import { agentResultZodModel, MAX_RESULT_BYTES } from "@/shared/agent-protocol/v1/work";
import { bodyWithin, jsonOf, refuse } from "./answer";
import { recorded, servedServer } from "./signed";

/** A 404 makes the Agent stop sending the item; a refused body fails it unless the result says it still runs. */
export async function postResult(request: Request): Promise<Response> {
    const body = await bodyWithin(request, MAX_RESULT_BYTES);
    if (!body) return refuse(413, "The result is larger than 320 KiB.");
    const server = await servedServer(request, body);
    if (server instanceof Response) return server;
    const json = jsonOf(body);
    const parsed = agentResultZodModel.safeParse(json);
    if (!parsed.success) {
        await failUnreadable(server.id, json);
        return refuse(400, "The result is invalid.");
    }
    const outcome = await agentWorkService.record(server.id, parsed.data);
    if (outcome === "unknown") return refuse(404, "This Server has no such work.");
    if (outcome === "invalid") return refuse(400, "The result's data is not its kind's.");
    return recorded();
}

/** A result that names its item but cannot be read fails the item, since the Agent drops it (agentWorkService). */
async function failUnreadable(serverId: string, json: unknown) {
    const named = z.object({ workId: idZodModel, state: z.unknown() }).safeParse(json);
    if (!named.success) return;
    const state = agentResultZodModel.shape.state.safeParse(named.data.state);
    await agentWorkService.recordUnreadable(serverId, named.data.workId, state.success ? state.data : undefined);
}
