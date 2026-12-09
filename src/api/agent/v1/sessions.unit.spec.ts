import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";

const mocks = vi.hoisted(() => ({ open: vi.fn(), report: vi.fn() }));
vi.mock("@/server/compute/agent-session.service", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: { open: mocks.open, report: mocks.report },
}));

import { AgentSessionRefusal, AgentSessionRefusedError } from "@/server/compute/agent-session.service";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import { handleGatewayRequest } from "./sessions";

const KEY = "k".repeat(40);
const open = {
    sessionId: "9e8d7c6b-5a49-4382-a716-0f1e2d3c4b5a",
    gateway: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
    gatewayUrl: "http://127.0.0.1:3901",
    serverId: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12",
    challenge: protocolV1Fixture<{ challenge: string }>("challenge.json").challenge,
    hello: "eyJwcm90b2NvbCI6MX0",
    signature: "A".repeat(86),
    address: "203.0.113.9",
};

function post(path: string, body: unknown, authorization = `Bearer ${KEY}`) {
    return new Request(`http://127.0.0.1:3851${path}`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });
}

describe("the API's routes for the Agent gateway", () => {
    beforeEach(() => {
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", KEY);
        mocks.open.mockReset();
        mocks.report.mockReset();
    });
    afterEach(() => vi.unstubAllEnvs());

    it("do not exist without the gateway key", async () => {
        for (const authorization of ["", "Bearer wrong", `Bearer ${KEY}x`, KEY]) {
            const response = await handleGatewayRequest(post("/internal/agent/v1/sessions", open, authorization));
            expect([response.status, await response.json()]).toEqual([404, { error: "Not found." }]);
        }
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "short");
        expect((await handleGatewayRequest(post("/internal/agent/v1/sessions", open, "Bearer short"))).status).toBe(
            404,
        );
        expect(mocks.open).not.toHaveBeenCalled();
    });

    it("answer the welcome of an opened session and the sessions it replaced", async () => {
        const welcome = protocolV1Fixture("welcome.json");
        const replaced = ["1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"];
        mocks.open.mockResolvedValue({ welcome, replaced });
        const response = await handleGatewayRequest(post("/internal/agent/v1/sessions", open));
        expect([response.status, await response.json()]).toEqual([200, { welcome, replaced }]);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(mocks.open).toHaveBeenCalledWith(open);
        const { address: _, ...withoutAddress } = open;
        expect((await handleGatewayRequest(post("/internal/agent/v1/sessions", withoutAddress))).status).toBe(400);
        await handleGatewayRequest(post("/internal/agent/v1/sessions", { ...open, address: null }));
        expect(mocks.open).toHaveBeenLastCalledWith({ ...open, address: null });
    });

    it("answer each refusal the Agent acts on as refusal.json, and every other refusal alike", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => log.mockRestore());
        for (const refused of ["revoked", "fenced", "protocol"] as const) {
            mocks.open.mockRejectedValueOnce(new AgentSessionRefusal(refused));
            const response = await handleGatewayRequest(post("/internal/agent/v1/sessions", open));
            expect([response.status, await response.json()]).toEqual([403, { refused, protocol: { min: 1, max: 1 } }]);
        }
        for (const reason of ["challenge", "gateway", "unknown", "signature", "hello", "replayed"] as const) {
            mocks.open.mockRejectedValueOnce(new AgentSessionRefusedError(reason));
            const response = await handleGatewayRequest(post("/internal/agent/v1/sessions", open));
            expect([response.status, await response.json()]).toEqual([401, { error: "The session is refused." }]);
        }
        expect(log).toHaveBeenCalledExactlyOnceWith(
            `[Agent gateway] A gateway names an instance URL the API refuses: ${open.gatewayUrl}`,
        );
        mocks.open.mockRejectedValueOnce(new TooManyRequestsException(undefined, 60));
        expect((await handleGatewayRequest(post("/internal/agent/v1/sessions", open))).status).toBe(429);
    });

    it("refuse a request the schema refuses, a large one, and hide a failure's message", async () => {
        expect((await handleGatewayRequest(post("/internal/agent/v1/sessions", { ...open, extra: 1 }))).status).toBe(
            400,
        );
        expect((await handleGatewayRequest(post("/internal/agent/v1/sessions", "{"))).status).toBe(400);
        const large = { ...open, hello: "a".repeat(30_000) };
        expect((await handleGatewayRequest(post("/internal/agent/v1/sessions", large))).status).toBe(413);
        mocks.open.mockRejectedValueOnce(new Error("database is down: password=secret"));
        const failed = await handleGatewayRequest(post("/internal/agent/v1/sessions", open));
        expect([failed.status, await failed.json()]).toEqual([
            500,
            { error: "The control plane could not answer. Try again." },
        ]);
    });

    it("take a gateway's report and answer the sessions it must close", async () => {
        mocks.report.mockResolvedValue({ closed: [open.sessionId] });
        const report = { gateway: open.gateway, live: [open.sessionId], ended: [] };
        const response = await handleGatewayRequest(post("/internal/agent/v1/sessions/report", report));
        expect([response.status, await response.json()]).toEqual([200, { closed: [open.sessionId] }]);
        expect(mocks.report).toHaveBeenCalledWith(open.gateway, [open.sessionId], []);
        const invalid = await handleGatewayRequest(
            post("/internal/agent/v1/sessions/report", { ...report, live: ["x"] }),
        );
        expect(invalid.status).toBe(400);
    });

    it("know no other route", async () => {
        const response = await handleGatewayRequest(post("/internal/agent/v1/sessions/other", {}));
        expect(response.status).toBe(404);
    });
});
