import { artifactResponse } from "@/server/compute/artifact-response.utils";
import { EnrollmentRefusedError } from "@/server/compute/server-enrollment.utils";
import serverInstallProgressService from "@/server/compute/server-install-progress.service";
import platformArtifactService from "@/server/platform/platform-artifact.service";
import { refuse } from "./answer";
import { bearerSetupCode, withinAttempts } from "./progress";

export const INSTALL_DOWNLOADS_PATH = "/v1/install/";
/** An install makes three downloads, and a resumed Agent binary a few more. */
const DOWNLOADS_PER_ADDRESS_PER_MINUTE = 60;

type Download = (request: Request, version: string) => Promise<Response | undefined>;

const fileResponse = (body: string | Uint8Array<ArrayBuffer>, contentType: string) =>
    new Response(body, { headers: { "content-type": contentType, "cache-control": "no-store" } });

function agentBinary(architecture: "amd64" | "arm64"): Download {
    return async (request, version) => {
        const { artifact, bytes } = await platformArtifactService.readArtifact(version, "compute", architecture);
        return artifactResponse(request, bytes, `fastploy-agent-linux-${architecture}`, artifact.sha256);
    };
}

const DOWNLOADS: Record<string, Download> = {
    "release.json": async (_request, version) => {
        const { release } = await platformArtifactService.readSignedRelease(version);
        return fileResponse(new Uint8Array(Buffer.from(release, "base64")), "application/json");
    },
    "release.json.sig": async (_request, version) => {
        const { releaseSignature } = await platformArtifactService.readSignedRelease(version);
        return releaseSignature ? fileResponse(`${releaseSignature}\n`, "text/plain; charset=utf-8") : undefined;
    },
    "fastploy-agent-linux-amd64": agentBinary("amd64"),
    "fastploy-agent-linux-arm64": agentBinary("arm64"),
};

export const INSTALL_DOWNLOADS = Object.keys(DOWNLOADS);

async function admitted(request: Request) {
    const setupCode = bearerSetupCode(request);
    if (!setupCode) return false;
    try {
        await serverInstallProgressService.installationOf(setupCode);
        return true;
    } catch (error) {
        if (error instanceof EnrollmentRefusedError) return false;
        throw error;
    }
}

/** A 404 says nothing more, and the limit is counted before the setup code is looked up. */
export async function installDownload(request: Request): Promise<Response> {
    const name = new URL(request.url).pathname.split(INSTALL_DOWNLOADS_PATH)[1] ?? "";
    const download = DOWNLOADS[name];
    if (!download) return refuse(404, "Not found.");
    if (!(await withinAttempts(request, "agent-install-download", DOWNLOADS_PER_ADDRESS_PER_MINUTE))) {
        return refuse(429, "Too many attempts. Try again in one minute.");
    }
    if (!(await admitted(request))) return refuse(404, "Not found.");
    try {
        const { version } = await platformArtifactService.readCurrentRelease();
        const response = await download(request, version);
        if (response) return response;
    } catch (error) {
        console.warn(`[Agent protocol] ${name} is unavailable:`, error instanceof Error ? error.message : error);
    }
    return refuse(503, "The control plane has no signed release to install from. Try again later.");
}
