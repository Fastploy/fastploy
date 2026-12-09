import tokenIssuerService from "@/server/platform/token-issuer.service";

export async function jwks() {
    return Response.json(await tokenIssuerService.jwks(), {
        headers: { "Cache-Control": "public, max-age=300" },
    });
}

/** Public by design. */
export async function openIdConfiguration() {
    return Response.json(tokenIssuerService.openIdConfiguration(), {
        headers: { "Cache-Control": "public, max-age=300" },
    });
}
