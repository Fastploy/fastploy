const mocks = vi.hoisted(() => ({
    requireReaderAccess: vi.fn(),
    fetch: vi.fn(),
    findParameter: vi.fn(),
    upsertParameter: vi.fn(),
    deleteParameters: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            parameter: {
                findUnique: mocks.findParameter,
                upsert: mocks.upsertParameter,
                deleteMany: mocks.deleteParameters,
            },
        },
    },
}));
vi.mock("./platform-operator.service", () => ({ default: { requireReaderAccess: mocks.requireReaderAccess } }));

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import upstreamReleaseService from "./upstream-release.service";

const session = { role: "platform_auditor" } as never;

function githubRelease(tag: string, body: string | null = "", prerelease = false) {
    return {
        tag_name: tag,
        html_url: `https://github.com/r/releases/tag/${tag}`,
        published_at: "2026-10-01T10:00:00Z",
        body,
        draft: false,
        prerelease,
    };
}

function answer(body: unknown, status = 200) {
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
}

function upstream(url: string) {
    if (url.includes("containerd/containerd"))
        return answer([
            githubRelease("v3.0.0", "Fixes CVE-2026-11111."),
            githubRelease("v2.4.99", null),
            githubRelease("v3.1.0-rc.1", "", true),
        ]);
    if (url.includes("moby/buildkit")) return answer({ message: "rate limited" }, 403);
    if (url.includes("distribution/distribution")) return answer({}, 500);
    if (url.endsWith("/tags/lts")) return answer({ name: "lts", digest: "sha256:lts" });
    if (url.includes("hub.docker.com"))
        return answer({
            results: [
                { name: "99.1", tag_last_pushed: "2026-10-02T00:00:00Z", digest: "sha256:innovation" },
                { name: "99.0.1", tag_last_pushed: "2026-10-02T00:00:00Z" },
                { name: "9.9.9", digest: "sha256:lts" },
                { name: "9.9", digest: "sha256:lts" },
                { name: "latest", digest: "sha256:innovation" },
            ],
        });
    if (url.endsWith("basecamp/kamal-proxy/tags?per_page=50")) return answer([{ name: "v99.0.1" }, { name: "v0.1.0" }]);
    if (url.includes("pgbouncer/pgbouncer")) return answer([]);
    return answer([githubRelease("v0.0.1")]);
}

describe("UpstreamReleaseService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findParameter.mockReset().mockResolvedValue(null);
        mocks.fetch.mockImplementation(upstream);
        vi.stubGlobal("fetch", mocks.fetch);
    });

    afterEach(() => vi.unstubAllGlobals());

    it("compares every pin with upstream, reading the pins themselves", async () => {
        const overview = await upstreamReleaseService.getOverview(session);
        const byId = Object.fromEntries(overview.map((dependency) => [dependency.id, dependency]));

        expect(mocks.requireReaderAccess).toHaveBeenCalledWith(session);
        const bundle = JSON.parse(await readFile("setup/server-bundle/bundle.base.json", "utf8"));
        expect(byId.containerd).toMatchObject({
            current: bundle.runtime.containerd.version,
            update: "MAJOR",
            releasesPage: "https://github.com/containerd/containerd/releases",
            newestInLine: { tag: "v2.4.99" },
        });
        if ("error" in byId.containerd) throw new Error("containerd was not checked");
        expect(byId.containerd.newer.map(({ tag, security, notes }) => [tag, security, notes])).toEqual([
            ["v3.0.0", true, "Fixes CVE-2026-11111."],
            ["v2.4.99", false, ""],
        ]);
        expect(byId.buildkit.current).toMatch(/^v\d+\.\d+\.\d+$/);
        expect(byId.node.current).toBe(`v${process.versions.node}`);
        expect(byId.runc).toMatchObject({ current: bundle.runtime.runc.version, update: "CURRENT", newer: [] });
        expect(byId["kamal-proxy"]).toMatchObject({
            current: (await readFile("proxy/NOTICE", "utf8")).match(/upstream release (v\d+\.\d+\.\d+)/)?.[1],
            group: "Server runtime",
            releasesPage: "https://github.com/basecamp/kamal-proxy/tags",
            // Its versions are tags without GitHub releases.
            newer: [{ tag: "v99.0.1", url: "https://github.com/basecamp/kamal-proxy/releases/tag/v99.0.1" }],
        });
    });

    it("reads the control plane's PostgreSQL from its Dockerfile", async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "fastploy-pins-"));
        const write = async (file: string, contents: string) => {
            await mkdir(path.dirname(path.join(root, file)), { recursive: true });
            await writeFile(path.join(root, file), contents);
        };
        await write("infra/postgres/Dockerfile", `FROM postgres:18.8-alpine@sha256:${"b".repeat(64)} AS patched\n`);
        for (const file of ["setup/server-bundle/bundle.base.json", "proxy/NOTICE"]) {
            await write(file, await readFile(file, "utf8"));
        }
        const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
        try {
            const overview = await upstreamReleaseService.getOverview(session);
            expect(overview.find(({ id }) => id === "postgres-control-plane")).toMatchObject({
                current: "18.8",
                group: "Control plane",
                pinnedIn: "infra/postgres/Dockerfile",
            });
        } finally {
            cwd.mockRestore();
            await rm(root, { recursive: true, force: true });
        }
    });

    it("follows each PostgreSQL major databases run: the newest every release, the older ones their patches", async () => {
        const builtFrom = async (file: string) =>
            (await readFile(file, "utf8")).match(/^FROM postgres:(\d+\.\d+)/m)?.[1];
        const overview = await upstreamReleaseService.getOverview(session);
        const current = (id: string) => overview.find((dependency) => dependency.id === id)?.current;
        expect(current("postgres")).toBe(await builtFrom("infra/app-postgres/19/Dockerfile"));
        expect(current("postgres-18")).toBe(await builtFrom("infra/app-postgres/18/Dockerfile"));
        expect(current("postgres-control-plane")).toBe(await builtFrom("infra/postgres/Dockerfile"));
        // 99.1 is a newer major, not a patch of 18.
        expect(overview.find(({ id }) => id === "postgres-18")).toMatchObject({ name: "PostgreSQL 18", newer: [] });
    });

    it("reads database images from their templates and their versions from Docker Hub", async () => {
        const overview = await upstreamReleaseService.getOverview(session);
        const postgres = overview.find(({ id }) => id === "postgres");
        expect(postgres).toMatchObject({
            current: expect.stringMatching(/^\d+\.\d+$/),
            releasesPage: "https://hub.docker.com/_/postgres/tags",
            update: "MAJOR",
            newer: [
                { tag: "99.1", url: "https://www.postgresql.org/docs/release/99.1/", security: false },
                { tag: "99.0.1" },
            ],
        });
        const mongodb = overview.find(({ id }) => id === "mongodb");
        expect(mongodb).toMatchObject({
            newer: [{ tag: "99.0.1", url: "https://www.mongodb.com/docs/manual/release-notes/99.0/" }],
        });
    });

    it("follows the long-term support line that upstream's lts tag points at", async () => {
        const overview = await upstreamReleaseService.getOverview(session);
        // 9.9.9 is the newest release of the line; 99.1 and 99.0.1 run ahead of it.
        expect(overview.find(({ id }) => id === "mysql")).toMatchObject({
            current: expect.stringMatching(/^9\.7\.\d+/),
            update: "MINOR",
            newer: [{ tag: "9.9.9", url: "https://dev.mysql.com/doc/relnotes/mysql/9.9/en/" }],
        });
        expect(overview.find(({ id }) => id === "mariadb")).toMatchObject({ update: "CURRENT", newer: [] });
        expect(mocks.fetch).toHaveBeenCalledWith(
            "https://hub.docker.com/v2/namespaces/library/repositories/mysql/tags/lts",
            expect.anything(),
        );
        expect(mocks.fetch).toHaveBeenCalledWith(
            "https://hub.docker.com/v2/namespaces/library/repositories/postgres/tags?page_size=100&ordering=last_updated",
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
    });

    it("keeps a dependency whose upstream did not answer, with the reason", async () => {
        const overview = await upstreamReleaseService.getOverview(session);
        expect(overview.find(({ id }) => id === "buildkit")).toMatchObject({
            error: "Upstream limits how often it is asked. Check again later.",
        });
        expect(overview.find(({ id }) => id === "registry")).toMatchObject({ error: "Upstream answered 500." });
        expect(overview.find(({ id }) => id === "pgbouncer")).toMatchObject({ error: "Upstream lists no releases." });
    });

    it("refuses someone without platform access", async () => {
        mocks.requireReaderAccess.mockRejectedValueOnce(new Error("You don't have access to this."));
        await expect(upstreamReleaseService.getOverview(session)).rejects.toThrow("You don't have access to this.");
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("keeps each check for six hours, for the pin it was made for", async () => {
        await upstreamReleaseService.getOverview(session);
        const [kept] = mocks.upsertParameter.mock.calls.map(([call]) => call.create);
        expect(kept.name).toMatch(/^upstreamCheck:/);
        mocks.fetch.mockClear();
        mocks.findParameter.mockImplementation(async ({ where }) =>
            mocks.upsertParameter.mock.calls.map(([call]) => call.create).find(({ name }) => name === where.name),
        );

        await upstreamReleaseService.getOverview(session);
        // Only the dependencies whose check failed are asked again.
        const asked = mocks.fetch.mock.calls.map(([url]) => String(url));
        expect(asked.some((url) => url.includes("containerd/containerd"))).toBe(false);
        expect(asked.some((url) => url.includes("moby/buildkit"))).toBe(true);
    });

    it("asks upstream again on Check now", async () => {
        await upstreamReleaseService.checkNow(session);
        expect(mocks.requireReaderAccess).toHaveBeenCalledWith(session);
        expect(mocks.deleteParameters).toHaveBeenCalledWith({ where: { name: { startsWith: "upstreamCheck:" } } });
    });
});
