import trafficBlockingService from "@/server/compute/traffic-blocking.service";
import sealedArtifactService from "@/server/runtime/sealed-artifact.service";
import { COUNTRY_RANGES_ARTIFACT, SEALED_ARTIFACT } from "@/shared/agent-protocol/v1/artifacts";
import { bodyWithin, refuse } from "./answer";
import { servedServer } from "./signed";

export const ARTIFACTS_PATH = "/v1/artifacts/";

/**
 * `country-ranges.<hash>` serves only the hash in the Server's desired state; `sealed.<hash>` only the Server it is
 * sealed to.
 */
export async function artifact(request: Request): Promise<Response> {
    const body = await bodyWithin(request, 0);
    if (!body) return refuse(413, "A request for an artifact has no body.");
    const server = await servedServer(request, body);
    if (server instanceof Response) return server;
    const id = new URL(request.url).pathname.split(ARTIFACTS_PATH)[1] ?? "";
    const sealedHash = SEALED_ARTIFACT.exec(id)?.[1];
    if (sealedHash) {
        const sealed = await sealedArtifactService.artifactFor(server.id, sealedHash);
        if (!sealed) return refuse(404, "Not found.");
        return new Response(new Uint8Array(sealed), {
            headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
        });
    }
    const hash = COUNTRY_RANGES_ARTIFACT.exec(id)?.[1];
    const ranges = hash && (await trafficBlockingService.countryRangesFor(server.computeId, hash));
    if (!ranges) return refuse(404, "Not found.");
    return new Response(new Uint8Array(ranges), {
        headers: { "cache-control": "no-store", "content-type": "application/json", "content-encoding": "gzip" },
    });
}
