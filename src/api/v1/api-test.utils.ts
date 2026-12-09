export function withApiKey(request: Request) {
    if (request.headers.has("authorization")) return request;
    const headers = new Headers(request.headers);
    headers.set("authorization", "Bearer fp_test_key");
    return new Request(request, { headers });
}
