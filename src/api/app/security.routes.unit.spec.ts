const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    audit: vi.fn(),
    setLockdown: vi.fn(),
    addRule: vi.fn(),
    deleteRule: vi.fn(),
    getSecurity: vi.fn(),
    getLockdown: vi.fn(),
    getTerminal: vi.fn(),
    getAccess: vi.fn(),
    listActivity: vi.fn(),
    getBlocking: vi.fn(),
    openTerminal: vi.fn(),
    getRecording: vi.fn(),
    removeKey: vi.fn(),
    setCloudflareOnly: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/server/compute/security-change.utils", () => ({ auditSecurityChange: mocks.audit }));
vi.mock("@/server/compute/security-policy.service", () => ({
    default: {
        setLockdown: mocks.setLockdown,
        addRule: mocks.addRule,
        deleteRule: mocks.deleteRule,
        getView: mocks.getLockdown,
    },
}));
vi.mock("@/server/compute/server-security.service", () => ({ default: { getComputeSecurity: mocks.getSecurity } }));
vi.mock("@/server/compute/server-terminal.service", () => ({
    default: { getView: mocks.getTerminal, open: mocks.openTerminal, getRecording: mocks.getRecording },
}));
vi.mock("@/server/compute/server-access.service", () => ({
    default: { getView: mocks.getAccess, requestKeyRemoval: mocks.removeKey },
}));
vi.mock("@/server/compute/security-activity.service", () => ({ default: { list: mocks.listActivity } }));
vi.mock("@/server/compute/traffic-blocking.service", () => ({
    default: { getView: mocks.getBlocking, setCloudflareOnly: mocks.setCloudflareOnly },
}));

import { createPipeline } from "@/api/pipeline";
import { resetLocalBuckets } from "@/api/rate-limit";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import { securityRoutes } from "./security.routes";

const ORIGIN = "https://app.fastploy.test";
const KEY = `SHA256:${"a".repeat(43)}`;
const person = (organizationRole: string) =>
    ({
        type: "session",
        session: { userId: "user-1", email: "owner@example.com", organizationId: "org-1", organizationRole },
    }) as RequesterIdentity;

let identity: RequesterIdentity | null;
const handle = createPipeline({
    surface: "app",
    routes: securityRoutes,
    identify: async () => ({ identity, setCookie: [] }),
});

const get = (path: string, headers: Record<string, string> = {}) =>
    handle(new Request(`${ORIGIN}/api/app${path}`, { headers }));
const post = (path: string, body: unknown = {}) =>
    handle(
        new Request(`${ORIGIN}/api/app${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: ORIGIN },
            body: JSON.stringify(body),
        }),
    );

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("PUBLIC_URL", ORIGIN);
    resetLocalBuckets();
    identity = person("owner");
    mocks.resolve.mockImplementation(async (_identity: unknown, _contract: unknown, params: { computeId?: string }) => {
        if (params.computeId === undefined) return { rows: {}, subject: {} };
        if (params.computeId !== "compute-1") throw new ApiNotFoundException();
        return { rows: { compute: { id: "compute-1" } }, subject: {} };
    });
});

afterAll(() => vi.unstubAllEnvs());

describe("Server security on /api/app", () => {
    it("answers 401 without a session, and 404 for another Organization's Compute", async () => {
        identity = null;
        expect((await get("/computes/compute-1/security")).status).toBe(401);
        identity = person("owner");
        expect((await get("/computes/compute-2/security")).status).toBe(404);
        expect((await post("/computes/compute-2/lockdown", { lockdown: "STRICT" })).status).toBe(404);
        expect(mocks.setLockdown).not.toHaveBeenCalled();
    });

    it("hides a Compute from someone who is not an owner or admin, and refuses them their address", async () => {
        identity = person("member");
        expect((await get("/computes/compute-1/security")).status).toBe(404);
        expect((await get("/me/address", { "cf-connecting-ip": "203.0.113.7" })).status).toBe(403);
    });

    it("reads the summary, lockdown, terminal and access at once, and the activity without its details", async () => {
        mocks.getSecurity.mockResolvedValue({
            servers: [],
            score: null,
            state: null,
            counts: { critical: 0, high: 0, medium: 0, low: 0 },
        });
        mocks.getLockdown.mockResolvedValue({ lockdown: "STANDARD", servers: [], rules: [], serverOptions: [] });
        mocks.getTerminal.mockResolvedValue({ enabled: false, servers: [], sessions: [] });
        mocks.getAccess.mockResolvedValue({ servers: [], keys: [], removals: [] });
        mocks.listActivity.mockResolvedValue([
            {
                id: "a-1",
                createdAt: new Date("2026-10-01T10:00:00Z"),
                action: "security.lockdown.change",
                summary: "Set the lockdown to Strict",
                serverName: null,
                actor: { type: "USER", name: "owner@example.com" },
                details: { lockdown: "STRICT" },
            },
        ]);
        const security = await get("/computes/compute-1/security");
        expect(security.status).toBe(200);
        expect(await security.json()).toMatchObject({
            lockdown: { lockdown: "STANDARD" },
            terminal: { enabled: false },
        });
        expect(mocks.getSecurity).toHaveBeenCalledWith("compute-1");

        const activity = await (await get("/computes/compute-1/security-activity")).json();
        expect(activity).toEqual([
            {
                id: "a-1",
                createdAt: "2026-10-01T10:00:00.000Z",
                action: "security.lockdown.change",
                summary: "Set the lockdown to Strict",
                serverName: null,
                actor: { type: "USER", name: "owner@example.com" },
            },
        ]);
    });

    it("reads blocking with the viewer's address and country, ignoring Cloudflare's unknown and Tor codes", async () => {
        mocks.getBlocking.mockResolvedValue({});
        await get("/computes/compute-1/traffic-blocking", { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "de" });
        expect(mocks.getBlocking).toHaveBeenLastCalledWith("compute-1", { address: "203.0.113.7", country: "DE" });
        for (const code of ["XX", "T1", "abc"]) {
            await get("/computes/compute-1/traffic-blocking", { "cf-ipcountry": code });
            expect(mocks.getBlocking).toHaveBeenLastCalledWith("compute-1", { address: null, country: null });
        }
    });

    it("answers with the visitor's address for a firewall rule, or says it cannot see one", async () => {
        const address = await get("/me/address", { "cf-connecting-ip": "2001:db8::7" });
        expect(await address.json()).toEqual({ address: "2001:db8::7" });
        const unseen = await get("/me/address", { "cf-connecting-ip": "unknown" });
        expect(unseen.status).toBe(400);
        expect(await unseen.json()).toMatchObject({ detail: "Fastploy can't see your address. Enter it yourself." });
    });

    it("refuses an invalid change with 422 before anything runs", async () => {
        expect((await post("/computes/compute-1/lockdown", { lockdown: "LOOSE" })).status).toBe(422);
        expect((await post("/computes/compute-1/firewall-rules", { ports: "x", protocol: "TCP" })).status).toBe(422);
        expect((await post("/computes/compute-1/ssh-keys/remove", { nodeId: "n" })).status).toBe(422);
        expect(mocks.setLockdown).not.toHaveBeenCalled();
        expect(mocks.addRule).not.toHaveBeenCalled();
    });

    it("saves the lockdown and records it in the audit log and the Security activity", async () => {
        const response = await post("/computes/compute-1/lockdown", { lockdown: "STRICT" });
        expect(response.status).toBe(200);
        expect(mocks.setLockdown).toHaveBeenCalledWith("compute-1", "STRICT");
        expect(mocks.audit).toHaveBeenCalledWith(identity?.session, "compute-1", {
            action: "security.lockdown.change",
            summary: "Set the lockdown to Strict",
            metadata: { lockdown: "STRICT" },
        });
    });

    it("adds and removes firewall rules, naming the Server a removed rule applied to", async () => {
        mocks.addRule.mockResolvedValue({ expiresAt: null });
        const rule = { ports: "22", protocol: "TCP", source: "203.0.113.4", nodeId: "", keepOpen: "ALWAYS" };
        expect((await post("/computes/compute-1/firewall-rules", rule)).status).toBe(200);
        expect(mocks.audit).toHaveBeenLastCalledWith(
            identity?.session,
            "compute-1",
            expect.objectContaining({ summary: "Opened TCP 22 to 203.0.113.4 on every Server" }),
        );

        mocks.deleteRule.mockResolvedValue({
            protocol: "TCP",
            portStart: 22,
            portEnd: 22,
            source: null,
            node: { id: "node-1", name: "test-bed-1" },
        });
        expect((await post("/computes/compute-1/firewall-rules/remove", { ruleId: "rule-1" })).status).toBe(200);
        expect(mocks.deleteRule).toHaveBeenCalledWith("compute-1", "rule-1");
        expect(mocks.audit).toHaveBeenLastCalledWith(
            identity?.session,
            "compute-1",
            {
                action: "security.firewall.delete",
                summary: "Removed the firewall rule TCP 22 to anyone on test-bed-1",
                metadata: { ruleId: "rule-1", protocol: "TCP", portStart: 22, portEnd: 22, source: null },
            },
            { id: "node-1", name: "test-bed-1" },
        );

        mocks.deleteRule.mockRejectedValue(new ServiceException("Firewall rule not found."));
        const missing = await post("/computes/compute-1/firewall-rules/remove", { ruleId: "rule-9" });
        expect(missing.status).toBe(400);
    });

    it("turns Cloudflare only on as confirmed", async () => {
        await post("/computes/compute-1/cloudflare-only", { enabled: true, confirmed: true });
        expect(mocks.setCloudflareOnly).toHaveBeenCalledWith("compute-1", true, true);
        expect(mocks.audit).toHaveBeenLastCalledWith(
            identity?.session,
            "compute-1",
            expect.objectContaining({ summary: "Accepted web traffic only from Cloudflare" }),
        );
    });

    it("opens a terminal on a Server of the Compute with the session and the request's headers", async () => {
        mocks.openTerminal.mockResolvedValue({ sessionId: "session-1" });
        const response = await post("/computes/compute-1/terminal", {
            serverId: "node-1",
            reason: "Check the disk space",
            code: "123456",
        });
        expect(await response.json()).toEqual({ sessionId: "session-1" });
        expect(mocks.openTerminal).toHaveBeenCalledWith(
            expect.objectContaining({
                computeId: "compute-1",
                nodeId: "node-1",
                reason: "Check the disk space",
                code: "123456",
                session: identity?.session,
                requestHeaders: expect.any(Headers),
            }),
        );
    });

    it("answers a recording only to a POST, and asks a Server to remove a key", async () => {
        mocks.getRecording.mockResolvedValue('{"version":2}');
        const recording = await post("/computes/compute-1/terminal-sessions/recording", { sessionId: "s-1" });
        expect(await recording.json()).toEqual({ recording: '{"version":2}' });
        expect(mocks.getRecording).toHaveBeenCalledWith("compute-1", "s-1");

        mocks.removeKey.mockResolvedValue({ removalId: "r-1", server: { id: "node-1", name: "test-bed-1" } });
        const key = { nodeId: "node-1", account: "root", fingerprint: KEY, confirmation: "root", code: "123456" };
        expect((await post("/computes/compute-1/ssh-keys/remove", key)).status).toBe(200);
        expect(mocks.removeKey).toHaveBeenCalledWith(expect.objectContaining({ ...key, computeId: "compute-1" }));
        expect(mocks.audit).toHaveBeenLastCalledWith(
            identity?.session,
            "compute-1",
            expect.objectContaining({ action: "security.ssh_key.remove" }),
            { id: "node-1", name: "test-bed-1" },
        );
    });
});
