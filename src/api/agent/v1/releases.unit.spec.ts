import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";

const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), readReleaseFile: vi.fn(), recordInstalled: vi.fn() }));
vi.mock("@/server/compute/agent-request.service", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: { authenticate: mocks.authenticate },
}));
vi.mock("@/server/platform/platform-artifact.service", () => ({
    default: { readReleaseFile: mocks.readReleaseFile },
}));
vi.mock("@/server/compute/server-agent-update.service", () => ({
    default: { recordInstalled: mocks.recordInstalled },
}));

import { AgentRequestRefusedError } from "@/server/compute/agent-request.service";
import { handleAgentV1Request } from "./index";

const server = { id: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12", computeId: "compute-1", protocolVersion: 1 };

function send(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
    return handleAgentV1Request(
        new Request(`https://app.test/api/agent${path}`, { method, headers: { ...headers }, body }),
    );
}

describe("protocol 1's releases and update confirmations", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.authenticate.mockResolvedValue(server);
    });

    it("serves a file of a registered release, verified, to a signed request", async () => {
        mocks.readReleaseFile.mockResolvedValue(Buffer.from("binary"));
        const response = await send("GET", "/v1/releases/0.63.0/fastploy-agent-linux-amd64");
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("binary");
        expect(response.headers.get("content-type")).toBe("application/octet-stream");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(mocks.readReleaseFile).toHaveBeenCalledWith("0.63.0", "fastploy-agent-linux-amd64");

        await send("GET", "/v1/releases/0.63.0/bundle.json");
        expect(mocks.readReleaseFile).toHaveBeenLastCalledWith("0.63.0", "bundle.json");
    });

    it("answers 404 for a file the release does not have, and refuses what is not a signed GET", async () => {
        mocks.readReleaseFile.mockResolvedValue(undefined);
        expect((await send("GET", "/v1/releases/0.63.0/other")).status).toBe(404);
        expect((await send("POST", "/v1/releases/0.63.0/release.json", "")).status).toBe(404);
        expect(
            (await send("GET", "/v1/releases/0.63.0/release.json", undefined, { "content-length": "4" })).status,
        ).toBe(413);
        mocks.authenticate.mockRejectedValueOnce(new AgentRequestRefusedError("signature"));
        const refused = await send("GET", "/v1/releases/0.63.0/release.json");
        expect([refused.status, await refused.json()]).toEqual([401, { error: "The signed request is refused." }]);
        mocks.authenticate.mockResolvedValueOnce({ ...server, protocolVersion: null });
        expect((await send("GET", "/v1/releases/0.63.0/release.json")).status).toBe(403);
        expect(mocks.readReleaseFile).toHaveBeenCalledTimes(1);
    });

    it("records the version an updated Agent confirms with installed.json", async () => {
        const response = await send("POST", "/v1/installed", JSON.stringify(protocolV1Fixture("installed.json")));
        expect([response.status, await response.json()]).toEqual([200, { status: "recorded" }]);
        expect(mocks.recordInstalled).toHaveBeenCalledWith(server.id, "0.8.0");
    });

    it("refuses a confirmation out of its shape or size, and from a refused signed request", async () => {
        expect((await send("POST", "/v1/installed", JSON.stringify({ version: "0.8.0", extra: 1 }))).status).toBe(400);
        expect((await send("POST", "/v1/installed", "{")).status).toBe(400);
        expect((await send("POST", "/v1/installed", JSON.stringify({ version: "x".repeat(2000) }))).status).toBe(413);
        mocks.authenticate.mockRejectedValueOnce(new AgentRequestRefusedError("signature"));
        expect((await send("POST", "/v1/installed", JSON.stringify({ version: "0.8.0" }))).status).toBe(401);
        expect(mocks.recordInstalled).not.toHaveBeenCalled();
    });
});
