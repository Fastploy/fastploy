import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";

const mocks = vi.hoisted(() => ({
    enroll: vi.fn(),
    authenticate: vi.fn(),
    installationOf: vi.fn(),
    recordBySetupCode: vi.fn(),
    recordForServer: vi.fn(),
    readCurrentRelease: vi.fn(),
    readSignedRelease: vi.fn(),
    readArtifact: vi.fn(),
}));
vi.mock("@/server/compute/server-enrollment.service", () => ({
    default: { enroll: mocks.enroll },
}));
vi.mock("@/server/compute/server-install-progress.service", () => ({
    default: {
        installationOf: mocks.installationOf,
        recordBySetupCode: mocks.recordBySetupCode,
        recordForServer: mocks.recordForServer,
    },
}));
vi.mock("@/server/platform/platform-artifact.service", () => ({
    default: {
        readCurrentRelease: mocks.readCurrentRelease,
        readSignedRelease: mocks.readSignedRelease,
        readArtifact: mocks.readArtifact,
    },
}));
vi.mock("@/server/compute/agent-request.service", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: { authenticate: mocks.authenticate },
}));

// The buckets live in PostgreSQL; this spec counts them in memory, one window per key.
vi.mock("@/server/utils/rate-limit-bucket.utils", () => {
    const counts = new Map<string, number>();
    return {
        takeSharedBucket: async (key: string) => {
            const count = (counts.get(key) ?? 0) + 1;
            counts.set(key, count);
            return { count, resetAt: new Date(Date.now() + 60_000) };
        },
        retryAfterSeconds: () => 60,
    };
});

import { AgentRequestRefusedError } from "@/server/compute/agent-request.service";
import { EnrollmentRefusedError, SETUP_CODE_REFUSED } from "@/server/compute/server-enrollment.utils";
import { assertRegistrationRateLimit } from "@/server/utils/registration-rate-limit.utils";
import { handleAgentV1Request } from "./index";

const enrollment = protocolV1Fixture<Record<string, unknown>>("enroll.request.json");
let address = 0;

/** From its own address, so the attempt limit stays out of the way. */
function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    address += 1;
    return new Request(`https://app.test/api/agent${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${address}`, ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });
}

describe("protocol 1 on the API", () => {
    beforeEach(() => {
        mocks.enroll.mockReset().mockResolvedValue(protocolV1Fixture("enroll.answer.json"));
    });

    it("enrolls with the fixture's request and answers the fixture's identity", async () => {
        const response = await handleAgentV1Request(post("/v1/enroll", enrollment));

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual(protocolV1Fixture("enroll.answer.json"));
        expect(mocks.enroll).toHaveBeenCalledWith(enrollment, { observedAddress: `198.51.100.${address}` });
    });

    it("answers a refusal with its reason, and every other failure as error.json does", async () => {
        mocks.enroll.mockRejectedValueOnce(new EnrollmentRefusedError("The enrollment proof does not verify."));
        const refused = await handleAgentV1Request(post("/v1/enroll", enrollment));
        expect([refused.status, await refused.json()]).toEqual([
            403,
            { error: "The enrollment proof does not verify." },
        ]);

        const invalid = await handleAgentV1Request(post("/v1/enroll", { ...enrollment, extra: true }));
        expect([invalid.status, await invalid.json()]).toEqual([400, { error: "The enrollment request is invalid." }]);
        const notJson = await handleAgentV1Request(post("/v1/enroll", "{"));
        expect(notJson.status).toBe(400);

        const large = await handleAgentV1Request(post("/v1/enroll", { ...enrollment, padding: "x".repeat(17_000) }));
        expect(large.status).toBe(413);
        const declared = await handleAgentV1Request(post("/v1/enroll", enrollment, { "content-length": "20000" }));
        expect(declared.status).toBe(413);

        mocks.enroll.mockRejectedValueOnce(new Error("database is down: password=secret"));
        const failed = await handleAgentV1Request(post("/v1/enroll", enrollment));
        expect([failed.status, await failed.json()]).toEqual([
            500,
            { error: "The control plane could not answer. Try again." },
        ]);
        expect(mocks.enroll).toHaveBeenCalledTimes(2);
    });

    it("allows sixty enrollments a minute from one address, apart from today's setup routes", async () => {
        const from = { "cf-connecting-ip": "192.0.2.77" };
        // The installer routes spent their ten attempts from this address; protocol 1 counts its own.
        for (let attempt = 0; attempt < 11; attempt++) {
            await assertRegistrationRateLimit(post("/v1/enroll", {}, from)).catch(() => {});
        }
        const statuses = [];
        for (let attempt = 0; attempt < 61; attempt++) {
            statuses.push((await handleAgentV1Request(post("/v1/enroll", enrollment, from))).status);
        }
        expect(statuses).toEqual([...Array(60).fill(200), 429]);
    });

    it("answers a Compute that takes too many enrollments with 429", async () => {
        mocks.enroll.mockRejectedValueOnce(
            new EnrollmentRefusedError("Too many Servers are enrolling in this Compute. Try again in one minute.", 429),
        );
        const response = await handleAgentV1Request(post("/v1/enroll", enrollment));
        expect(response.status).toBe(429);
    });

    describe("install progress", () => {
        const setupCode = "FP-ABCD-EFGH-JKLM-NPQR";
        const bySetupCode = { authorization: `Bearer ${setupCode}` };
        const preflight = protocolV1Fixture<Record<string, unknown>>("progress.preflight.json");
        const server = {
            id: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12",
            computeId: "c",
            name: "home-vm-2",
            protocolVersion: 1,
        };

        beforeEach(() => {
            mocks.recordBySetupCode.mockReset().mockResolvedValue(undefined);
            mocks.recordForServer.mockReset().mockResolvedValue(undefined);
            mocks.authenticate.mockReset().mockResolvedValue(server);
        });

        it("takes a step with the setup code before enrollment, and as a signed request after", async () => {
            const early = await handleAgentV1Request(post("/v1/progress", preflight, bySetupCode));
            expect([early.status, await early.json()]).toEqual([200, { status: "recorded" }]);
            expect(mocks.recordBySetupCode).toHaveBeenCalledWith(setupCode, preflight);
            expect(mocks.authenticate).not.toHaveBeenCalled();

            const later = protocolV1Fixture<Record<string, unknown>>("progress.json");
            const signed = { authorization: "Fastploy-Agent server=s,ts=1,nonce=n,sig=s" };
            const response = await handleAgentV1Request(post("/v1/progress", later, signed));
            expect([response.status, await response.json()]).toEqual([200, { status: "recorded" }]);
            expect(mocks.authenticate).toHaveBeenCalledWith(
                expect.any(Request),
                new TextEncoder().encode(JSON.stringify(later)),
            );
            expect(mocks.recordForServer).toHaveBeenCalledWith(server.id, later);
            expect(mocks.recordBySetupCode).toHaveBeenCalledTimes(1);
        });

        it("answers a refused setup code, step or signed request with its status, and records nothing", async () => {
            mocks.recordBySetupCode.mockRejectedValueOnce(new EnrollmentRefusedError(SETUP_CODE_REFUSED));
            const refused = await handleAgentV1Request(post("/v1/progress", preflight, bySetupCode));
            expect([refused.status, await refused.json()]).toEqual([403, { error: SETUP_CODE_REFUSED }]);

            mocks.authenticate.mockRejectedValueOnce(new AgentRequestRefusedError("signature"));
            const unsigned = await handleAgentV1Request(post("/v1/progress", preflight));
            expect([unsigned.status, await unsigned.json()]).toEqual([
                401,
                { error: "The signed request is refused." },
            ]);
            expect(mocks.recordForServer).not.toHaveBeenCalled();
        });

        // The Agent cuts a detail at 4,000 bytes; in UTF-8 and escaped in JSON that is more than 4 KiB of body.
        it("takes the longest detail the schema allows, in any script", async () => {
            const detail = `${"é".repeat(1999)}\n${"€".repeat(2000)}`;
            const longest = await handleAgentV1Request(
                post("/v1/progress", { ...preflight, state: "FAILED", detail }, bySetupCode),
            );
            expect(longest.status).toBe(200);
            expect(mocks.recordBySetupCode).toHaveBeenCalledWith(setupCode, expect.objectContaining({ detail }));
        });

        it("refuses a report over 16 KiB and one the schema refuses", async () => {
            const large = await handleAgentV1Request(
                post("/v1/progress", { ...preflight, padding: "x".repeat(16 * 1024) }, bySetupCode),
            );
            expect([large.status, await large.json()]).toEqual([
                413,
                { error: "The progress report is larger than 16 KiB." },
            ]);
            for (const body of [
                { ...preflight, step: "build" },
                { ...preflight, extra: true },
                { ...preflight, state: "DONE" },
                "{",
            ]) {
                const invalid = await handleAgentV1Request(post("/v1/progress", body, bySetupCode));
                expect([invalid.status, await invalid.json()]).toEqual([
                    400,
                    { error: "The progress report is invalid." },
                ]);
            }
            expect(mocks.recordBySetupCode).not.toHaveBeenCalled();
        });

        it("allows 120 reports a minute from one address with a setup code", async () => {
            const from = { ...bySetupCode, "cf-connecting-ip": "192.0.2.88" };
            const statuses = [];
            for (let attempt = 0; attempt < 121; attempt++) {
                statuses.push((await handleAgentV1Request(post("/v1/progress", preflight, from))).status);
            }
            expect(statuses).toEqual([...Array(120).fill(200), 429]);
        });
    });

    describe("the installer and its downloads", () => {
        /** From its own address unless `headers` name one, so the attempt limit stays out of the way. */
        const get = (path: string, headers: Record<string, string> = {}) => {
            address += 1;
            return new Request(`https://app.test/api/agent${path}`, {
                headers: { "cf-connecting-ip": `198.51.100.${address}`, ...headers },
            });
        };
        const withCode = { authorization: "Bearer FP-ABCD-EFGH-JKLM-NPQR" };
        const release = Buffer.from('{\n    "version": "1.0.0"\n}\n');
        const binary = Buffer.from("fastploy-agent");

        beforeEach(() => {
            vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
            mocks.installationOf.mockReset().mockResolvedValue({ setupCodeId: "t", computeId: "c" });
            mocks.readCurrentRelease.mockReset().mockResolvedValue({ version: "1.0.0" });
            mocks.readSignedRelease.mockReset().mockResolvedValue({
                release: release.toString("base64"),
                releaseSignature: "c2lnbmF0dXJl",
            });
            mocks.readArtifact.mockReset().mockResolvedValue({ artifact: { sha256: "a".repeat(64) }, bytes: binary });
        });
        afterEach(() => vi.unstubAllEnvs());

        it("serves install.sh under /api/agent/install.sh as a shell script", async () => {
            const response = await handleAgentV1Request(get("/install.sh"));

            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
            expect(response.headers.get("cache-control")).toBe("no-store");
            expect(await response.text()).toContain('AGENTS_URL="https://agents.fastploy.test"');
        });

        it("serves the current release's exact bytes, its signature and the Agent for each architecture", async () => {
            const manifest = await handleAgentV1Request(get("/v1/install/release.json", withCode));
            expect(Buffer.from(await manifest.arrayBuffer())).toEqual(release);
            expect(manifest.headers.get("cache-control")).toBe("no-store");
            const signature = await handleAgentV1Request(get("/v1/install/release.json.sig", withCode));
            expect(await signature.text()).toBe("c2lnbmF0dXJl\n");
            expect(mocks.readSignedRelease).toHaveBeenCalledWith("1.0.0");

            for (const architecture of ["amd64", "arm64"]) {
                const agent = await handleAgentV1Request(
                    get(`/v1/install/fastploy-agent-linux-${architecture}`, withCode),
                );
                expect([agent.status, Buffer.from(await agent.arrayBuffer())]).toEqual([200, binary]);
                expect(mocks.readArtifact).toHaveBeenLastCalledWith("1.0.0", "compute", architecture);
            }
            const resumed = await handleAgentV1Request(
                get("/v1/install/fastploy-agent-linux-amd64", { ...withCode, range: "bytes=9-" }),
            );
            expect([resumed.status, await resumed.text()]).toEqual([206, "agent"]);
            expect(mocks.installationOf).toHaveBeenCalledWith("FP-ABCD-EFGH-JKLM-NPQR");
        });

        it("allows 60 downloads a minute from one address, before it looks the setup code up", async () => {
            const from = { ...withCode, "cf-connecting-ip": "192.0.2.99" };
            const statuses = [];
            for (let attempt = 0; attempt < 61; attempt++) {
                statuses.push((await handleAgentV1Request(get("/v1/install/release.json.sig", from))).status);
            }
            expect(statuses).toEqual([...Array(60).fill(200), 429]);
            expect(mocks.installationOf).toHaveBeenCalledTimes(60);

            const refused = await handleAgentV1Request(get("/v1/install/release.json", from));
            expect([refused.status, await refused.json()]).toEqual([
                429,
                { error: "Too many attempts. Try again in one minute." },
            ]);
        });

        it("answers 404 without a setup code that could still enroll, saying no more", async () => {
            mocks.installationOf.mockRejectedValueOnce(new EnrollmentRefusedError(SETUP_CODE_REFUSED));
            for (const request of [
                get("/v1/install/release.json"),
                get("/v1/install/release.json", { authorization: "Fastploy-Agent server=s" }),
                get("/v1/install/release.json", withCode),
            ]) {
                const response = await handleAgentV1Request(request);
                expect([response.status, await response.json()]).toEqual([404, { error: "Not found." }]);
            }
            expect(mocks.readCurrentRelease).not.toHaveBeenCalled();
        });

        it("answers 503 while there is no signed release, as in development", async () => {
            const unavailable = { error: "The control plane has no signed release to install from. Try again later." };
            mocks.readSignedRelease.mockResolvedValue({
                release: release.toString("base64"),
                releaseSignature: undefined,
            });
            const unsigned = await handleAgentV1Request(get("/v1/install/release.json.sig", withCode));
            expect([unsigned.status, await unsigned.json()]).toEqual([503, unavailable]);

            mocks.readArtifact.mockRejectedValueOnce(new Error("This release has no Agent artifact."));
            const missing = await handleAgentV1Request(get("/v1/install/fastploy-agent-linux-arm64", withCode));
            expect(missing.status).toBe(503);

            mocks.readCurrentRelease.mockRejectedValue(new Error("no verified platform release bundle mounted"));
            const none = await handleAgentV1Request(get("/v1/install/release.json", withCode));
            expect([none.status, await none.json()]).toEqual([503, unavailable]);
        });
    });

    it("knows no other endpoint yet", async () => {
        for (const request of [
            post("/v1/progress/extra", {}),
            new Request("https://app.test/api/agent/v1/install.sh"),
            new Request("https://app.test/api/agent/v1/enroll", { method: "GET" }),
            post("/v1/enroll/extra", enrollment),
        ]) {
            const response = await handleAgentV1Request(request);
            expect([response.status, await response.json()]).toEqual([404, { error: "Not found." }]);
        }
        expect(mocks.enroll).not.toHaveBeenCalled();
    });
});
