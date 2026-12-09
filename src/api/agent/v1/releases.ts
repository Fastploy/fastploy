import serverAgentUpdateService from "@/server/compute/server-agent-update.service";
import platformArtifactService from "@/server/platform/platform-artifact.service";
import { agentInstalledZodModel } from "@/shared/agent-protocol/v1/reports";
import { bodyWithin, jsonOf, refuse } from "./answer";
import { recorded, servedServer } from "./signed";

export const RELEASES_PATH = "/v1/releases/";
const MAX_INSTALLED_BYTES = 1024;

/** Each file is verified against the release's pins before it is served; the Agent verifies it again. */
export async function releaseFile(request: Request): Promise<Response> {
    const body = await bodyWithin(request, 0);
    if (!body) return refuse(413, "A request for a release file has no body.");
    const server = await servedServer(request, body);
    if (server instanceof Response) return server;
    const rest = new URL(request.url).pathname.split(RELEASES_PATH)[1] ?? "";
    const [version = "", ...file] = rest.split("/");
    const bytes = await platformArtifactService.readReleaseFile(version, file.join("/"));
    if (!bytes) return refuse(404, "Not found.");
    return new Response(new Uint8Array(bytes), {
        headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
    });
}

export async function installed(request: Request): Promise<Response> {
    const body = await bodyWithin(request, MAX_INSTALLED_BYTES);
    if (!body) return refuse(413, "The confirmation is larger than 1 KiB.");
    const server = await servedServer(request, body);
    if (server instanceof Response) return server;
    const parsed = agentInstalledZodModel.safeParse(jsonOf(body));
    if (!parsed.success) return refuse(400, "The confirmation is invalid.");
    await serverAgentUpdateService.recordInstalled(server.id, parsed.data.version);
    return recorded();
}
