import { bytesWithin } from "@/server/utils/limited-body.utils";

const NO_STORE = { "cache-control": "no-store" };

export const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export const refuse = (status: number, error: string) => answer({ error }, status);

/** A declared length over the limit is refused before anything is read. */
export async function bodyWithin(request: Request, limit: number): Promise<Uint8Array | undefined> {
    if (Number(request.headers.get("content-length") ?? 0) > limit) return undefined;
    const body = await bytesWithin(request, limit);
    return body && new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

/** PostgreSQL's text holds no NUL, which a container's output may carry. */
const withoutNul = (_key: string, value: unknown) => (typeof value === "string" ? value.replaceAll("\0", "") : value);

export function jsonOf(body: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body), withoutNul);
    } catch {
        return undefined;
    }
}
