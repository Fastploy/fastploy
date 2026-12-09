export function artifactResponse(request: Request, binary: Buffer, filename: string, sha256: string) {
    const range = request.headers.get("range");
    let start = 0;
    let status = 200;
    if (range) {
        const match = /^bytes=(\d+)-$/.exec(range);
        start = match ? Number.parseInt(match[1], 10) : binary.length;
        if (!Number.isSafeInteger(start) || start >= binary.length) {
            return new Response(null, {
                status: 416,
                headers: {
                    "Accept-Ranges": "bytes",
                    "Content-Range": `bytes */${binary.length}`,
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            });
        }
        status = 206;
    }
    const body = binary.subarray(start);
    const headers: Record<string, string> = {
        "Accept-Ranges": "bytes",
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(body.length),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Fastploy-SHA256": sha256,
    };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${binary.length - 1}/${binary.length}`;
    return new Response(new Uint8Array(body), { status, headers });
}
