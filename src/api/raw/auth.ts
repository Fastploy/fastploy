import { auth } from "@/server/auth/better-auth";

/**
 * Fastploy changes Organizations, members and invitations through its own routes, which keep its rules, such as the
 * last owner or admin.
 */
const ORGANIZATION_CHANGES = new Set(["/api/auth/organization/set-active", "/api/auth/organization/accept-invitation"]);

export async function handleAuthRequest(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (
        request.method === "POST" &&
        pathname.startsWith("/api/auth/organization/") &&
        !ORGANIZATION_CHANGES.has(pathname)
    )
        return Response.json({ message: "Not found" }, { status: 404 });
    return auth.handler(request);
}
