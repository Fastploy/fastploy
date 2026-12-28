import { auth } from "@/server/auth/better-auth";
import { bytesWithin } from "@/server/utils/limited-body.utils";
import { MAX_BODY_BYTES } from "../same-origin";

/**
 * Fastploy changes Organizations, members and invitations through its own routes, which keep its rules, such as the
 * last owner or admin.
 */
const ORGANIZATION_CHANGES = new Set([
    "/api/auth/organization/set-active",
    "/api/auth/organization/accept-invitation",
    "/api/auth/organization/reject-invitation",
]);

export async function handleAuthRequest(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (
        request.method === "POST" &&
        pathname.startsWith("/api/auth/organization/") &&
        !ORGANIZATION_CHANGES.has(pathname)
    )
        return Response.json({ message: "Not found" }, { status: 404 });
    if (!request.body) return auth.handler(request);
    const body = await bytesWithin(request, MAX_BODY_BYTES);
    if (!body) return Response.json({ message: "The request body is too large." }, { status: 413 });
    return auth.handler(new Request(request, { body }));
}
