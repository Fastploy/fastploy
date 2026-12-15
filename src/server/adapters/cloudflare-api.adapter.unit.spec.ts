import cloudflareApiAdapter, { CloudflareApiError } from "./cloudflare-api.adapter";

function reply(result: unknown, options: { status?: number; totalPages?: number; page?: number } = {}) {
    const status = options.status ?? 200;
    return new Response(
        JSON.stringify({
            success: status < 400,
            result,
            errors: status < 400 ? [] : [{ message: "The bucket you tried to create already exists" }],
            result_info: { page: options.page ?? 1, total_pages: options.totalPages ?? 1 },
        }),
        { status, headers: { "Content-Type": "application/json" } },
    );
}

describe("CloudflareApiAdapter", () => {
    afterEach(() => vi.restoreAllMocks());

    it("lists every page of accounts with the bearer token", async () => {
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(reply([{ id: "a1", name: "One", settings: {} }], { totalPages: 2 }))
            .mockResolvedValueOnce(reply([{ id: "a2", name: "Two" }], { page: 2, totalPages: 2 }));
        await expect(cloudflareApiAdapter.accounts("token-1")).resolves.toEqual([
            { id: "a1", name: "One" },
            { id: "a2", name: "Two" },
        ]);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            "https://api.cloudflare.com/client/v4/accounts?per_page=50&page=1",
            "https://api.cloudflare.com/client/v4/accounts?per_page=50&page=2",
        ]);
        expect(new Headers(fetch.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer token-1");
    });

    it("finds an active zone by its exact name", async () => {
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                reply([{ id: "z1", name: "Example.com", account: { id: "a1", name: "One" }, status: "active" }]),
            );
        await expect(cloudflareApiAdapter.zone("t", "example.com")).resolves.toEqual({
            id: "z1",
            name: "Example.com",
            account: { id: "a1", name: "One" },
        });
        expect(String(fetch.mock.calls[0][0])).toContain("/zones?name=example.com&status=active&per_page=50");
        fetch.mockResolvedValueOnce(reply([]));
        await expect(cloudflareApiAdapter.zone("t", "missing.com")).resolves.toBeUndefined();
    });

    it("lists every zone the token reaches, with its account", async () => {
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                reply([{ id: "z1", name: "one.com", account: { id: "a1", name: "One" }, status: "pending" }]),
            );
        await expect(cloudflareApiAdapter.zones("t")).resolves.toEqual([
            { id: "z1", name: "one.com", account: { id: "a1", name: "One" } },
        ]);
        expect(fetch.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/zones?per_page=50&page=1");
        fetch.mockResolvedValueOnce(reply([]));
        await cloudflareApiAdapter.zones("t", { active: true });
        expect(fetch.mock.calls[1][0]).toBe(
            "https://api.cloudflare.com/client/v4/zones?status=active&per_page=50&page=1",
        );
    });

    it("reads a zone's name by its ID", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(reply({ id: "z1", name: "Example.com" }));
        await expect(cloudflareApiAdapter.zoneName("t", "z1")).resolves.toBe("example.com");
        expect(fetch.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/zones/z1");
    });

    it("reads a zone's SSL mode and creates buckets, reporting Cloudflare's error", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(reply({ id: "ssl", value: "flexible" }));
        await expect(cloudflareApiAdapter.sslMode("t", "z1")).resolves.toBe("flexible");
        fetch.mockResolvedValueOnce(reply({ name: "backups" }));
        await cloudflareApiAdapter.createBucket("t", "a1", "backups");
        expect(fetch.mock.calls[1][0]).toBe("https://api.cloudflare.com/client/v4/accounts/a1/r2/buckets");
        expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ name: "backups" });
        fetch.mockResolvedValueOnce(reply(null, { status: 409 }));
        await expect(cloudflareApiAdapter.createBucket("t", "a1", "backups")).rejects.toThrow("already exists");
    });

    it("carries Cloudflare's status and error code, which tell R2 not being enabled from other refusals", async () => {
        const answer = (status: number, errors: unknown[]) =>
            new Response(JSON.stringify({ success: false, result: null, errors }), { status });
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(answer(403, [{ code: 10042, message: "Please enable R2 through the Dashboard." }]));
        const refused = await cloudflareApiAdapter.createBucket("t", "a1", "backups").catch((error) => error);
        expect(refused).toBeInstanceOf(CloudflareApiError);
        expect(refused).toMatchObject({ status: 403, code: 10042, r2NotEnabled: true });
        expect(refused.message).toBe(
            "Cloudflare request failed (HTTP 403, code 10042): Please enable R2 through the Dashboard.",
        );

        fetch.mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }));
        const unavailable = await cloudflareApiAdapter.accounts("t").catch((error) => error);
        expect(unavailable).toMatchObject({ status: 502, code: undefined, r2NotEnabled: false });
        expect(unavailable.message).toBe("Cloudflare request failed (HTTP 502)");
    });

    it("reads a pasted token's ID as an account token, then as a user token", async () => {
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(reply({ id: "account-token", status: "active" }));
        await expect(cloudflareApiAdapter.tokenId("pasted", "a1")).resolves.toBe("account-token");
        expect(fetch.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/accounts/a1/tokens/verify");

        fetch
            .mockResolvedValueOnce(reply(null, { status: 401 }))
            .mockResolvedValueOnce(reply({ id: "user-token", status: "active" }));
        await expect(cloudflareApiAdapter.tokenId("pasted", "a1")).resolves.toBe("user-token");
        expect(fetch.mock.calls[2][0]).toBe("https://api.cloudflare.com/client/v4/user/tokens/verify");

        fetch.mockResolvedValueOnce(reply({ id: "old", status: "disabled" }));
        await expect(cloudflareApiAdapter.tokenId("pasted", "a1")).rejects.toThrow("not active");
        fetch.mockResolvedValue(reply(null, { status: 401 }));
        await expect(cloudflareApiAdapter.tokenId("pasted", "a1")).rejects.toThrow("did not recognize");
    });

    it("sets a zone's SSL/TLS mode and purges hostnames from its cache", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(reply({ id: "ssl", value: "strict" }));
        await cloudflareApiAdapter.setSslMode("t", "z1", "strict");
        expect(fetch.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/zones/z1/settings/ssl");
        expect(fetch.mock.calls[0][1]).toMatchObject({ method: "PATCH", body: JSON.stringify({ value: "strict" }) });

        fetch.mockResolvedValueOnce(reply({ id: "purge" }));
        await cloudflareApiAdapter.purgeHosts("t", "z1", ["a.example.com", "b.example.com"]);
        expect(fetch.mock.calls[1][0]).toBe("https://api.cloudflare.com/client/v4/zones/z1/purge_cache");
        expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
            hosts: ["a.example.com", "b.example.com"],
        });

        fetch.mockResolvedValueOnce(reply({ id: "ssl_automatic_mode", value: "auto" }));
        await expect(cloudflareApiAdapter.sslAutomaticMode("t", "z1")).resolves.toBe("auto");
        expect(fetch.mock.calls[2][0]).toBe(
            "https://api.cloudflare.com/client/v4/zones/z1/settings/ssl_automatic_mode",
        );
        fetch.mockResolvedValueOnce(reply({ id: "ssl_automatic_mode", value: "custom" }));
        await cloudflareApiAdapter.setSslAutomaticMode("t", "z1", "custom");
        expect(fetch.mock.calls[3][1]).toMatchObject({ method: "PATCH", body: JSON.stringify({ value: "custom" }) });
    });

    it("finds a permission group by its exact name, and says when Cloudflare has none by that name", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            reply([
                { id: "g-read", name: "Workers R2 Storage Bucket Item Read" },
                { id: "g-write", name: "Workers R2 Storage Bucket Item Write" },
            ]),
        );
        await expect(
            cloudflareApiAdapter.permissionGroupId("t", "a1", "Workers R2 Storage Bucket Item Write"),
        ).resolves.toBe("g-write");
        expect(fetch.mock.calls[0][0]).toBe(
            "https://api.cloudflare.com/client/v4/accounts/a1/tokens/permission_groups?name=Workers+R2+Storage+Bucket+Item+Write",
        );
        fetch.mockResolvedValueOnce(reply([]));
        await expect(cloudflareApiAdapter.permissionGroupId("t", "a1", "Missing")).rejects.toThrow(
            "Cloudflare has no permission group named Missing.",
        );
    });

    it("creates an account token with one policy, and deletes it, a token already gone included", async () => {
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(reply({ id: "token-1", value: "secret-value", name: "Fastploy – b" }));
        await expect(
            cloudflareApiAdapter.createAccountToken("t", "a1", {
                name: "Fastploy – b",
                permissionGroupId: "g-write",
                resources: { "com.cloudflare.edge.r2.bucket.a1_default_b": "*" },
            }),
        ).resolves.toEqual({ id: "token-1", value: "secret-value" });
        expect(fetch.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/accounts/a1/tokens");
        expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
            name: "Fastploy – b",
            policies: [
                {
                    effect: "allow",
                    permission_groups: [{ id: "g-write" }],
                    resources: { "com.cloudflare.edge.r2.bucket.a1_default_b": "*" },
                },
            ],
        });

        fetch.mockResolvedValueOnce(reply({ id: "token-1" }));
        await cloudflareApiAdapter.deleteAccountToken("t", "a1", "token-1");
        expect(fetch.mock.calls[1][0]).toBe("https://api.cloudflare.com/client/v4/accounts/a1/tokens/token-1");
        expect(fetch.mock.calls[1][1]).toMatchObject({ method: "DELETE" });
        fetch.mockResolvedValueOnce(reply(null, { status: 404 }));
        await expect(cloudflareApiAdapter.deleteAccountToken("t", "a1", "token-1")).resolves.toBeUndefined();
        fetch.mockResolvedValueOnce(reply(null, { status: 403 }));
        await expect(cloudflareApiAdapter.deleteAccountToken("t", "a1", "token-1")).rejects.toThrow("HTTP 403");
    });

    it("answers GraphQL data, and throws GraphQL's own error even with HTTP 200", async () => {
        const graphql = (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(graphql({ data: { viewer: 1 }, errors: null }));
        await expect(cloudflareApiAdapter.graphql("t", "query { viewer }", { zoneTag: "z1" })).resolves.toEqual({
            viewer: 1,
        });
        expect(fetch.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/graphql");
        expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
            query: "query { viewer }",
            variables: { zoneTag: "z1" },
        });
        fetch.mockResolvedValueOnce(graphql({ data: null, errors: [{ message: "not authorized for that zone" }] }));
        await expect(cloudflareApiAdapter.graphql("t", "q", {})).rejects.toThrow(
            "Cloudflare request failed (HTTP 200): not authorized for that zone",
        );
        fetch.mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }));
        await expect(cloudflareApiAdapter.graphql("t", "q", {})).rejects.toThrow(
            "Cloudflare request failed (HTTP 502)",
        );
    });
});
