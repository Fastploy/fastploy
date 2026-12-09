import type { Contract } from "@/shared/api/contract";
import { problem } from "./problem";

/** What a request body may hold unless its contract says more, such as a Compose import or a file mount. */
export const MAX_BODY_BYTES = 1024 * 1024;

const SAFE_SITE = new Set(["same-origin"]);
/** A GET may also come from a typed URL or a bookmark, which no other site can make. */
const SAFE_SITE_FOR_GET = new Set(["same-origin", "none"]);

export function sendsJson(request: Request) {
    return request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

export const notJson = () => problem(415, "Unsupported Media Type", "Send the body as application/json.");
export const tooLarge = () => problem(413, "Payload Too Large", "The request body is too large.");

export function bodyLimit(contract: Contract) {
    return contract.maxBodyBytes ?? MAX_BODY_BYTES;
}

/** `null` once past `limit` bytes: the read stops and the rest is never buffered, whatever `Content-Length` said. */
export async function readBodyText(request: Request, limit: number): Promise<string | null> {
    if (!request.body) return "";
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
        size += read.value.byteLength;
        if (size > limit) {
            await reader.cancel();
            return null;
        }
        chunks.push(read.value);
    }
    return Buffer.concat(chunks).toString("utf8");
}

export function checkBodySize(request: Request, contract: Contract) {
    const length = Number(request.headers.get("content-length") ?? 0);
    return length > bodyLimit(contract) ? tooLarge() : undefined;
}

/**
 * A browser sends the session cookie with requests other sites make: a change must be JSON, which a cross-site form
 * cannot send, with the public origin as `Origin`; a GET may come from the same origin or a typed URL. API-key requests
 * skip this.
 */
export function checkRequestShape(request: Request, contract: Contract, publicOrigin: string) {
    const site = request.headers.get("sec-fetch-site");
    if (contract.method === "GET") {
        if (site !== null && !SAFE_SITE_FOR_GET.has(site)) return refused("This request came from another site.");
        return checkBodySize(request, contract);
    }
    if (contract.method === "POST" && !sendsJson(request)) return notJson();
    if (request.headers.get("origin") !== publicOrigin) return refused("This request did not come from Fastploy.");
    if (site !== null && !SAFE_SITE.has(site)) return refused("This request came from another site.");
    return checkBodySize(request, contract);
}

function refused(detail: string) {
    return problem(403, "Forbidden", detail);
}
