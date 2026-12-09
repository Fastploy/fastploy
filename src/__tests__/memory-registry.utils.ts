import { createHash } from "node:crypto";
import type { FakeRegistry } from "./fake-agent.utils";

const digestOf = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const answer = (status: number, headers: Record<string, string> = {}, body?: Buffer) =>
    new Response(body ? new Uint8Array(body) : null, { status, headers });

type Request = Parameters<FakeRegistry>[0];

/**
 * A Compute's registry in memory, for a FakeServer's `registry` route: the part of the Distribution API a copy into it
 * uses (registry.service.ts, `mirror`), checking each blob's digest as Distribution does. registry.integration.spec.ts
 * runs the copy against Distribution itself.
 */
export function memoryRegistry() {
    const manifests = new Map<string, { bytes: Buffer; mediaType: string }>();
    const blobs = new Map<string, Buffer>();
    const uploads = new Map<string, Buffer[]>();
    let uploadCount = 0;

    function manifest({ method, headers, body }: Request, repository: string, reference: string) {
        if (method === "PUT") {
            const stored = { bytes: body, mediaType: headers["content-type"] ?? "" };
            manifests.set(`${repository}@${reference}`, stored);
            manifests.set(`${repository}@${digestOf(body)}`, stored);
            return answer(201, { "docker-content-digest": digestOf(body) });
        }
        const found = manifests.get(`${repository}@${reference}`);
        if (!found) return answer(404);
        const named = { "content-type": found.mediaType, "docker-content-digest": digestOf(found.bytes) };
        return answer(200, named, method === "GET" ? found.bytes : undefined);
    }

    function blob({ method }: Request, repository: string, digest: string) {
        const found = blobs.get(`${repository}@${digest}`);
        if (!found) return answer(404);
        return answer(200, {}, method === "GET" ? found : undefined);
    }

    function upload({ method, body }: Request, url: URL, repository: string, reference: string) {
        const id = reference || `upload-${++uploadCount}`;
        const location = { location: `/v2/${repository}/blobs/uploads/${id}?_state=${id}` };
        if (method === "POST") {
            uploads.set(id, []);
            return answer(202, location);
        }
        const parts = uploads.get(id);
        if (!parts) return answer(404);
        parts.push(body);
        if (method === "PATCH") return answer(202, location);
        const content = Buffer.concat(parts);
        const digest = url.searchParams.get("digest");
        if (digest !== digestOf(content)) return answer(400);
        uploads.delete(id);
        blobs.set(`${repository}@${digest}`, content);
        return answer(201);
    }

    const route: FakeRegistry = async (request) => {
        const url = new URL(request.path, "http://registry/");
        const [, repository = "", kind, reference = ""] =
            /^\/v2\/(.+)\/(manifests|blobs\/uploads|blobs)\/?([^/]*)$/.exec(url.pathname) ?? [];
        if (kind === "manifests") return manifest(request, repository, reference);
        if (kind === "blobs") return blob(request, repository, reference);
        if (kind === "blobs/uploads") return upload(request, url, repository, reference);
        return answer(404);
    };

    return {
        route,
        /** The references of a repository's manifests, tags and digests both. */
        references: (repository: string) =>
            [...manifests.keys()].filter((key) => key.startsWith(`${repository}@`)).map((key) => key.split("@")[1]),
    };
}
