const loadConfig = vi.hoisted(() => vi.fn());

vi.mock("../domains/platform-domain-config.utils", () => ({
    PlatformDomainConfigUtils: { load: loadConfig },
}));

import { ServiceException } from "@/shared/model/service.exception.model";
import { CloudflareDnsAdapter, CloudflareUnavailableException } from "./cloudflare-dns.adapter";

const config = {
    name: "fastploy.app",
    cloudflareZoneId: "a".repeat(32),
    cloudflareApiTokenFile: "/secret",
    cloudflareApiToken: "secret-token-value-for-tests",
    ttlSeconds: 60,
};
const zoneRecords = `https://api.cloudflare.com/client/v4/zones/${config.cloudflareZoneId}/dns_records`;

function reply(result: unknown, status = 200) {
    return new Response(
        JSON.stringify({ success: status < 400, result, errors: status < 400 ? [] : [{ code: 81044 }] }),
        {
            status,
            headers: { "Content-Type": "application/json" },
        },
    );
}

describe("CloudflareDnsAdapter", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        loadConfig.mockResolvedValue(config);
    });

    it("creates a DNS-only A record tagged with its group comment", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        fetchMock.mockResolvedValueOnce(reply([]));
        fetchMock.mockResolvedValueOnce(
            reply({ id: "record-1", type: "A", name: "web-acme.fastploy.app", content: "203.0.113.10", ttl: 60 }),
        );

        await new CloudflareDnsAdapter().syncRecords(
            "A",
            "web-acme.fastploy.app",
            ["203.0.113.10"],
            "fastploy compute c1",
        );

        expect(fetchMock.mock.calls[1][0]).toBe(zoneRecords);
        expect(JSON.parse(fetchMock.mock.calls[1][1]?.body as string)).toMatchObject({
            type: "A",
            content: "203.0.113.10",
            proxied: false,
            comment: "fastploy compute c1",
        });
        expect((fetchMock.mock.calls[1][1]?.headers as Record<string, string> | undefined)?.Authorization).toBe(
            `Bearer ${config.cloudflareApiToken}`,
        );
    });

    it("keeps one Server's record, adds the second and removes what no longer serves", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const current = { id: "keep", type: "A", content: "203.0.113.10", comment: "fastploy compute c1", ttl: 60 };
        fetchMock.mockResolvedValueOnce(reply([current, { ...current, id: "stale", content: "203.0.113.99" }]));
        fetchMock.mockResolvedValueOnce(reply({ id: "stale" }));
        fetchMock.mockResolvedValueOnce(reply({ id: "added" }));

        await new CloudflareDnsAdapter().syncRecords(
            "A",
            "web-acme.fastploy.app",
            ["203.0.113.10", "203.0.113.11"],
            "fastploy compute c1",
        );

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(fetchMock.mock.calls[1][0]).toBe(`${zoneRecords}/stale`);
        expect(fetchMock.mock.calls[1][1]?.method).toBe("DELETE");
        expect(JSON.parse(fetchMock.mock.calls[2][1]?.body as string)).toMatchObject({ content: "203.0.113.11" });
    });

    it("proxies a record in place, without removing it, and creates new ones proxied", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const current = { id: "keep", type: "A", content: "203.0.113.10", comment: "fastploy compute c1", ttl: 60 };
        fetchMock.mockResolvedValueOnce(reply([{ ...current, proxied: false }]));
        fetchMock.mockImplementation(async () => reply({ id: "any" }));

        await new CloudflareDnsAdapter().syncRecords(
            "A",
            "web-acme.fastploy.app",
            ["203.0.113.10", "203.0.113.11"],
            "fastploy compute c1",
            true,
        );

        expect(
            fetchMock.mock.calls.slice(1).map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))]),
        ).toEqual([
            [`${zoneRecords}/keep`, "PATCH", { proxied: true }],
            [zoneRecords, "POST", expect.objectContaining({ content: "203.0.113.11", proxied: true })],
        ]);
    });

    it("turns proxying of a name's A records on or off without creating any", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        fetchMock.mockResolvedValueOnce(
            reply([
                { id: "direct", type: "A", content: "203.0.113.10", proxied: false },
                { id: "already", type: "A", content: "203.0.113.11", proxied: true },
            ]),
        );
        fetchMock.mockImplementation(async () => reply({ id: "direct" }));

        await new CloudflareDnsAdapter().setProxied("web-acme.fastploy.app", true);

        expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("type")).toBe("A");
        expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [url, init?.method])).toEqual([
            [`${zoneRecords}/direct`, "PATCH"],
        ]);
    });

    it("writes TXT values quoted, reads them without quotes, and quotes ones written before", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const name = "3a0f0be3.acme.fastploy.app";
        const txt = { type: "TXT", comment: "fastploy delegation", ttl: 60 };
        fetchMock.mockResolvedValueOnce(
            reply([
                { ...txt, id: "quoted", content: '"kept-value"' },
                { ...txt, id: "bare", content: "old-value" },
            ]),
        );
        fetchMock.mockImplementation(async () => reply({ id: "any" }));

        await new CloudflareDnsAdapter().syncRecords("TXT", name, ["kept-value", "old-value"], "fastploy delegation");

        expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [url, init?.method])).toEqual([
            [`${zoneRecords}/bare`, "DELETE"],
            [zoneRecords, "POST"],
        ]);
        expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({
            type: "TXT",
            content: '"old-value"',
            proxied: false,
        });

        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(
            reply([
                { ...txt, content: '"a"' },
                { ...txt, content: "b" },
                { ...txt, content: '"' },
            ]),
        );
        await expect(new CloudflareDnsAdapter().recordValues("TXT", name)).resolves.toEqual(["a", "b", '"']);
    });

    it("points a challenge name at the delegation target", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        fetchMock.mockResolvedValueOnce(reply([]));
        fetchMock.mockResolvedValueOnce(reply({ id: "cname" }));

        await new CloudflareDnsAdapter().syncRecords(
            "CNAME",
            "_acme-challenge.web-acme.fastploy.app",
            ["Delegation-Label.acme.fastploy.app."],
            "fastploy compute c1",
        );

        expect(JSON.parse(fetchMock.mock.calls[1][1]?.body as string)).toMatchObject({
            type: "CNAME",
            name: "_acme-challenge.web-acme.fastploy.app",
            content: "delegation-label.acme.fastploy.app",
        });
    });

    it("reads the comment of every record at a name, whatever its type, empty where it has none", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        fetchMock.mockResolvedValueOnce(
            reply([
                {
                    id: "r1",
                    type: "A",
                    name: "*.fastploy.app",
                    content: "203.0.113.10",
                    ttl: 1,
                    comment: "Fastploy Domain d2",
                },
                { id: "r2", type: "AAAA", name: "*.fastploy.app", content: "2001:db8::1", ttl: 1, comment: null },
            ]),
        );

        await expect(new CloudflareDnsAdapter().commentsAt("*.fastploy.app")).resolves.toEqual([
            "Fastploy Domain d2",
            "",
        ]);
        const url = new URL(fetchMock.mock.calls[0][0] as string);
        expect(url.searchParams.get("name")).toBe("*.fastploy.app");
        expect(url.searchParams.has("type")).toBe(false);
    });

    it("tells Cloudflare being busy or failing apart from a refusal", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const failure = (status: number, message: string) =>
            new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message }] }), { status });
        fetchMock.mockResolvedValueOnce(failure(503, "Service unavailable"));
        fetchMock.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }));
        fetchMock.mockResolvedValueOnce(failure(403, "Authentication error"));
        const adapter = new CloudflareDnsAdapter();

        await expect(adapter.commentsAt("a.fastploy.app")).rejects.toBeInstanceOf(CloudflareUnavailableException);
        await expect(adapter.commentsAt("a.fastploy.app")).rejects.toThrow(
            new CloudflareUnavailableException("Cloudflare DNS request failed with HTTP 502."),
        );
        const refused = await adapter.commentsAt("a.fastploy.app").catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(ServiceException);
        expect(refused).not.toBeInstanceOf(CloudflareUnavailableException);
    });

    it("refuses records outside the platform domain before sending a request", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        await expect(new CloudflareDnsAdapter().deleteRecords("www.example.com")).rejects.toThrow(
            "must stay inside fastploy.app",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("deletes every record of a group and treats already missing records as removed", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        fetchMock.mockImplementation(async (url, init) => {
            if (init?.method === "DELETE") return reply(null, 404);
            return reply(String(url).includes("type=A&") ? [{ id: "gone" }] : []);
        });

        await expect(new CloudflareDnsAdapter().deleteRecordsByComment("fastploy compute c1")).resolves.toBeUndefined();
        expect(fetchMock.mock.calls[0][0]).toContain("comment.exact=fastploy+compute+c1");
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url)).toEqual([
            `${zoneRecords}/gone`,
        ]);
    });

    it("removes records found on every page of a group", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const record = (name: string) => ({ id: name, name, type: "A", content: "203.0.113.99", ttl: 60 });
        const page = (result: unknown[], pageNumber: number) =>
            new Response(JSON.stringify({ success: true, result, result_info: { page: pageNumber, total_pages: 2 } }), {
                status: 200,
            });
        fetchMock.mockImplementation(async (url) => {
            const search = new URL(String(url)).searchParams;
            if (search.get("type") !== "A") return reply([]);
            return search.get("page") === "1"
                ? page([record("a.fastploy.app")], 1)
                : search.get("page") === "2"
                  ? page([record("b.fastploy.app")], 2)
                  : reply([]);
        });

        await new CloudflareDnsAdapter().deleteRecordsByComment("fastploy compute c1");

        const deleted = fetchMock.mock.calls
            .filter(([, init]) => init?.method === "DELETE")
            .map(([url]) => String(url).split("/").at(-1));
        expect(deleted).toEqual(["a.fastploy.app", "b.fastploy.app"]);
    });
});
