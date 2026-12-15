import * as z from "zod";
import cloudflareConnectionService, {
    CloudflareConnectError,
} from "@/server/connections/cloudflare-connection.service";
import cloudflareDomainService from "@/server/domains/cloudflare-domain.service";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import type { CloudflareConnectOutcome } from "@/shared/model/cloudflare.model";
import { callbackAdmin, callbackFailure } from "./callback.utils";

const callbackQuery = z.object({
    state: z.string().min(32).max(128),
    code: z.string().min(1).max(2048),
});

function outcomeUrl(origin: string, outcome: CloudflareConnectOutcome) {
    return `${origin}/settings/integrations?cloudflare=${outcome}`;
}

export async function cloudflareCallback(request: Request) {
    const origin = requiredPublicOrigin();
    const session = await callbackAdmin(request, outcomeUrl(origin, "forbidden"));
    if (session instanceof Response) return session;
    const { searchParams } = new URL(request.url);
    const error = searchParams.get("error");
    if (error) {
        // Only a person declining is a denial; anything else is a problem on the way.
        if (error !== "access_denied") console.error("[Cloudflare] Authorization failed.", error);
        return Response.redirect(outcomeUrl(origin, error === "access_denied" ? "denied" : "failed"), 307);
    }
    const parsed = callbackQuery.safeParse(Object.fromEntries(searchParams));
    if (!parsed.success) return Response.redirect(outcomeUrl(origin, "invalid"), 307);
    let returnPath: string | null;
    try {
        ({ returnPath } = await cloudflareConnectionService.completeConnect(session, parsed.data));
    } catch (error) {
        return callbackFailure(
            error,
            (known) => (known instanceof CloudflareConnectError ? known.outcome : undefined),
            (outcome) => outcomeUrl(origin, outcome),
            "[Cloudflare] Connection callback failed.",
        );
    }
    await cloudflareDomainService
        .adoptAll(session.organizationId)
        .catch((error) =>
            console.warn("[Cloudflare] Domains not adopted.", error instanceof Error ? error.message : error),
        );
    return Response.redirect(returnPath ? `${origin}${returnPath}` : outcomeUrl(origin, "connected"), 307);
}
