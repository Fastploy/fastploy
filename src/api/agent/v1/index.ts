import { AGENT_PROTOCOL_MOUNT } from "@/server/compute/agent-request.service";
import { refuse } from "./answer";
import { ARTIFACTS_PATH, artifact } from "./artifacts";
import { enroll } from "./enroll";
import { INSTALL_DOWNLOADS, INSTALL_DOWNLOADS_PATH, installDownload } from "./install-downloads";
import { installScriptHandler } from "./install-script";
import { progress } from "./progress";
import { installed, RELEASES_PATH, releaseFile } from "./releases";
import { reportHandler, runtimeReport } from "./reports";
import { postResult } from "./results";
import { pendingWork } from "./work";

type Handler = (request: Request) => Promise<Response>;

/** `GET /install.sh` is served under `/api/agent/install.sh`, where the gateway sends it. */
const ROUTES: Record<string, Handler> = {
    "GET /install.sh": installScriptHandler,
    ...Object.fromEntries(INSTALL_DOWNLOADS.map((name) => [`GET ${INSTALL_DOWNLOADS_PATH}${name}`, installDownload])),
    "POST /v1/enroll": enroll,
    "POST /v1/installed": installed,
    "POST /v1/progress": progress,
    "GET /v1/work": pendingWork,
    "POST /v1/results": postResult,
    "POST /v1/reports/security": reportHandler("security"),
    "POST /v1/reports/facts": reportHandler("facts"),
    "POST /v1/reports/mesh": reportHandler("mesh"),
    "POST /v1/reports/storage": reportHandler("storage"),
    "POST /v1/reports/runtime": runtimeReport,
};

function routeOf(method: string, path: string): Handler | undefined {
    const artifactId = path.startsWith(ARTIFACTS_PATH) ? path.slice(ARTIFACTS_PATH.length) : undefined;
    if (method === "GET" && artifactId && !artifactId.includes("/")) return artifact;
    if (method === "GET" && path.startsWith(RELEASES_PATH)) return releaseFile;
    return ROUTES[`${method} ${path}`];
}

export async function handleAgentV1Request(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.slice(AGENT_PROTOCOL_MOUNT.length);
    const handler = routeOf(request.method, path);
    if (!handler) return refuse(404, "Not found.");
    try {
        return await handler(request);
    } catch (error) {
        console.error(`[Agent protocol] ${request.method} ${path} failed`, error);
        return refuse(500, "The control plane could not answer. Try again.");
    }
}
