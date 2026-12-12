import * as z from "zod";
import githubAppService, { GitHubConnectError } from "@/server/connections/github-app.service";
import { getPublicOrigin } from "@/server/utils/public-origin.utils";
import type { GitHubConnectOutcome } from "@/shared/model/github-app.model";
import { callbackAdmin, callbackFailure } from "./callback.utils";

const callbackQuery = z.object({
    code: z.string().min(1),
    state: z.string().min(32),
    installation_id: z.string().regex(/^\d+$/).optional(),
});

export const githubCallbackPath = "/api/v1/integrations/github/oauth/callback";

/**
 * GitHub sends an installation only from its install page; from its user authorization, Fastploy links what the
 * person may already link, or sends them on to install the GitHub App.
 */
async function connect({
    installation_id,
    ...input
}: z.infer<typeof callbackQuery> & { userId: string; redirectUri: string }) {
    if (installation_id) {
        await githubAppService.completeInstallation({ ...input, installationId: installation_id });
        return undefined;
    }
    return (await githubAppService.completeAuthorization(input)).installUrl;
}

export async function githubCallback(request: Request) {
    const origin = getPublicOrigin(request.url);
    const callbackUrl = new URL(request.url);
    const outcomeUrl = (outcome: GitHubConnectOutcome) => `${origin}/settings/integrations?github=${outcome}`;
    const session = await callbackAdmin(request, outcomeUrl("forbidden"));
    if (session instanceof Response) return session;
    // A member of a GitHub organization who is not its owner can only request the install; no installation comes back.
    if (callbackUrl.searchParams.get("setup_action") === "request")
        return Response.redirect(outcomeUrl("requested"), 307);
    const parsed = callbackQuery.safeParse(Object.fromEntries(callbackUrl.searchParams));
    if (!parsed.success) return Response.redirect(outcomeUrl("invalid"), 307);
    try {
        const installUrl = await connect({
            ...parsed.data,
            userId: session.userId,
            redirectUri: `${origin}${githubCallbackPath}`,
        });
        return Response.redirect(installUrl ?? outcomeUrl("connected"), 307);
    } catch (error) {
        return callbackFailure<GitHubConnectOutcome>(
            error,
            (known) => (known instanceof GitHubConnectError ? known.outcome : undefined),
            outcomeUrl,
            "GitHub App callback failed:",
        );
    }
}
