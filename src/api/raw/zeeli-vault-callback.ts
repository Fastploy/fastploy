import * as z from "zod";
import zeeliVaultLinkService, { ZeeliVaultConnectError } from "@/server/connections/zeeli-vault-link.service";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import type { ZeeliVaultConnectOutcome } from "@/shared/model/zeeli-vault.model";
import { type EnvironmentRef, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { callbackAdmin, callbackFailure } from "./callback.utils";

const callbackQuery = z.object({
    state: z.string().min(32).max(128),
    link: z.string().regex(/^[\w-]{1,128}$/),
});

function outcomeUrl(origin: string, outcome: ZeeliVaultConnectOutcome, target?: EnvironmentRef) {
    if (!target) return `${origin}/projects?zeeliVault=${outcome}`;
    return `${origin}${environmentPath(target)}?zeeliVault=${outcome}`;
}

export async function zeeliVaultCallback(request: Request) {
    const origin = requiredPublicOrigin();
    const session = await callbackAdmin(request, outcomeUrl(origin, "forbidden"));
    if (session instanceof Response) return session;
    const parsed = callbackQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) return Response.redirect(outcomeUrl(origin, "invalid"), 307);
    try {
        const target = await zeeliVaultLinkService.completeConnect(session, {
            state: parsed.data.state,
            vaultLinkId: parsed.data.link,
        });
        return Response.redirect(outcomeUrl(origin, "connected", target), 307);
    } catch (error) {
        const target = error instanceof ZeeliVaultConnectError ? error.target : undefined;
        return callbackFailure(
            error,
            (known) => (known instanceof ZeeliVaultConnectError ? known.outcome : undefined),
            (outcome) => outcomeUrl(origin, outcome, target),
            "[ZeeliVault] Connection callback failed.",
        );
    }
}
