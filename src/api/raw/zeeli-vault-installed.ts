import * as z from "zod";
import zeeliVaultInstallationService from "@/server/connections/zeeli-vault-installation.service";
import { ZeeliVaultConnectError } from "@/server/connections/zeeli-vault-link.service";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import type { ZeeliVaultConnectOutcome } from "@/shared/model/zeeli-vault.model";
import { callbackAdmin, callbackFailure } from "./callback.utils";

const installedQuery = z.object({
    state: z.string().min(32).max(128),
    installation: z.string().regex(/^[\w-]{1,128}$/),
});

const outcomeUrl = (origin: string, outcome: ZeeliVaultConnectOutcome) =>
    `${origin}/settings/integrations?zeeliVault=${outcome}`;

export async function zeeliVaultInstalled(request: Request) {
    const origin = requiredPublicOrigin();
    const session = await callbackAdmin(request, outcomeUrl(origin, "forbidden"));
    if (session instanceof Response) return session;
    const parsed = installedQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) return Response.redirect(outcomeUrl(origin, "invalid"), 307);
    try {
        await zeeliVaultInstallationService.completeInstall(session, {
            state: parsed.data.state,
            vaultInstallationId: parsed.data.installation,
        });
        return Response.redirect(outcomeUrl(origin, "connected"), 307);
    } catch (error) {
        return callbackFailure(
            error,
            (known) => (known instanceof ZeeliVaultConnectError ? known.outcome : undefined),
            (outcome) => outcomeUrl(origin, outcome),
            "[ZeeliVault] Installation callback failed.",
        );
    }
}
