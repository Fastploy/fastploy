import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import { cleanSecurityReport } from "@/__tests__/server-security-test.utils";
import dataAccess from "@/server/adapters/db.client";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import securityActivityService, { SECURITY_ACTIVITY_RETENTION_MS } from "@/server/compute/security-activity.service";
import serverAccessService, { KEY_REMOVAL_WAIT_MS } from "@/server/compute/server-access.service";
import serverSecurityService from "@/server/compute/server-security.service";
import type { ServerSecurityReport, ServerSignIn, ServerSshKey } from "@/shared/model/server-security-report.model";
import type { UserSession } from "@/shared/model/sim-session.model";

const mocks = vi.hoisted(() => ({ verifyTOTP: vi.fn() }));
vi.mock("@/server/auth/better-auth", () => ({ auth: { api: { verifyTOTP: mocks.verifyTOTP } } }));

const ROOT_KEY = `SHA256:${"a".repeat(43)}`;
const OTHER_KEY = `SHA256:${"b".repeat(43)}`;

function key(account: string, fingerprint: string, overrides: Partial<ServerSshKey> = {}): ServerSshKey {
    return {
        account,
        type: "ssh-ed25519",
        fingerprint,
        comment: `${account}@laptop`,
        from: "",
        command: "",
        options: "",
        file: `/home/${account}/.ssh/authorized_keys`,
        ...overrides,
    };
}

function signIn(at: string, overrides: Partial<ServerSignIn> = {}): ServerSignIn {
    return {
        at: new Date(at),
        account: "root",
        source: "203.0.113.4",
        method: "SSH_KEY",
        keyFingerprint: ROOT_KEY,
        identity: "",
        line: "pts/0",
        ...overrides,
    };
}

function report(
    collectedAt: string,
    { signIns = [] as ServerSignIn[], keys = [key("root", ROOT_KEY)] } = {},
): ServerSecurityReport {
    return {
        ...cleanSecurityReport(new Date(collectedAt)),
        signIns: { entries: signIns, wtmp: true, journal: true, journalPersistent: true },
        sshKeys: { keys, malformedLines: 0, truncated: false },
    };
}

describe("Server access with PostgreSQL", () => {
    createPrismaTestContext("server-access");

    beforeEach(() => {
        mocks.verifyTOTP.mockReset();
        mocks.verifyTOTP.mockResolvedValue({ token: "session" });
    });

    async function setup() {
        const { organization, compute } = await createTestOrganizationAndCompute("access");
        const email = `admin-${crypto.randomUUID()}@example.com`;
        const user = await dataAccess.client.user.create({
            data: { id: crypto.randomUUID(), name: email, email, emailVerified: true, twoFactorEnabled: true },
        });
        const nodeId = crypto.randomUUID();
        await dataAccess.client.computeNode.create({
            data: {
                id: nodeId,
                computeId: compute.id,
                name: "test-bed-1",
                privateIp: "10.206.140.1",
                networkInterface: "wg0",
                agentCredentialHash: crypto.randomUUID(),
                status: "ACTIVE",
                agentVersion: "0.5.0",
            },
        });
        const credential = { id: nodeId, name: "test-bed-1", computeId: compute.id };
        const session: UserSession = {
            userId: user.id,
            email,
            organizationId: organization.id,
            organizationRole: "admin",
        };
        const ingest = (value: ServerSecurityReport) => serverSecurityService.storeReport(credential, value);
        const removal = (overrides: Partial<{ account: string; fingerprint: string; confirmation: string }> = {}) =>
            serverAccessService.requestKeyRemoval({
                computeId: compute.id,
                nodeId,
                account: "root",
                fingerprint: ROOT_KEY,
                confirmation: "root",
                code: "123456",
                session,
                requestHeaders: new Headers(),
                ...overrides,
            });
        return { organization, compute, nodeId, credential, session, ingest, removal };
    }

    it("records each new sign-in once and leaves the backlog of the first report alone", async () => {
        const { compute, ingest } = await setup();
        const old = signIn("2026-09-20T08:00:00Z");
        await ingest(report("2026-09-25T12:00:00Z", { signIns: [old] }));
        expect(await securityActivityService.list(compute.id)).toEqual([]);

        const tailscale = signIn("2026-09-25T15:00:00Z", {
            source: "fd7a:115c:a1e0::1",
            method: "TAILSCALE_SSH",
            identity: "alice@example.com",
            keyFingerprint: "",
        });
        const later = report("2026-09-25T18:00:00Z", { signIns: [tailscale, old] });
        await ingest(later);
        // The next report lists it again, now found in wtmp only: still one entry.
        await ingest(
            report("2026-09-26T00:00:00Z", { signIns: [{ ...tailscale, method: "REMOTE", identity: "" }, old] }),
        );

        const activity = await securityActivityService.list(compute.id);
        expect(activity).toEqual([
            {
                id: expect.any(String),
                createdAt: tailscale.at,
                action: "server.sign_in",
                summary: "Sign-in: root from fd7a:115c:a1e0::1 by Tailscale SSH as alice@example.com",
                serverName: "test-bed-1",
                actor: { type: "SYSTEM", name: "Fastploy" },
                details: {
                    account: "root",
                    source: "fd7a:115c:a1e0::1",
                    method: "TAILSCALE_SSH",
                    keyFingerprint: "",
                    identity: "alice@example.com",
                },
            },
        ]);

        await alertDetectionService.checkServerSignIns(new Date("2026-09-25T20:00:00Z"));
        const [alert] = await dataAccess.client.alert.findMany({ where: { kind: "SERVER_SIGN_IN" } });
        expect(alert).toMatchObject({ subjectName: `Server test-bed-1 on Compute ${compute.name}`, resolvedAt: null });
        expect(alert.detail).toContain("root from fd7a:115c:a1e0::1 by Tailscale SSH as alice@example.com at");
        // A day after the latest sign-in it closes quietly.
        await alertDetectionService.checkServerSignIns(new Date("2026-09-26T16:00:00Z"));
        expect(await dataAccess.client.alert.count({ where: { kind: "SERVER_SIGN_IN", resolvedAt: null } })).toBe(0);
        expect(await dataAccess.client.alertDelivery.count({ where: { event: "RESOLVED" } })).toBe(0);
    });

    it("records nothing for a report from an Agent too old to list sign-ins", async () => {
        const { compute, ingest } = await setup();
        const { signIns: _signIns, sshKeys: _keys, ...old } = report("2026-09-25T12:00:00Z");
        await ingest(old);
        await ingest(report("2026-09-25T18:00:00Z", { signIns: [signIn("2026-09-25T17:00:00Z")] }));
        expect(await securityActivityService.list(compute.id)).toEqual([]);
        const view = await serverAccessService.getView(compute.id);
        expect(view.servers[0].status).toBe("REPORTED");
    });

    it("shows each Server's sign-ins and groups a key that several accounts accept", async () => {
        const { compute, nodeId, ingest } = await setup();
        expect((await serverAccessService.getView(compute.id)).servers[0]).toMatchObject({ status: "WAITING" });
        const { signIns: _signIns, sshKeys: _keys, ...old } = report("2026-09-25T12:00:00Z");
        await ingest(old);
        expect((await serverAccessService.getView(compute.id)).servers[0]).toMatchObject({ status: "UPDATE_AGENT" });

        const shared = key("deploy", ROOT_KEY, { from: "10.0.0.0/8", comment: "ci" });
        const value = report("2026-09-25T18:00:00Z", {
            signIns: [signIn("2026-09-25T17:00:00Z")],
            keys: [key("root", ROOT_KEY), shared, key("root", OTHER_KEY)],
        });
        value.signIns = { entries: value.signIns?.entries ?? [], wtmp: false, journal: true, journalPersistent: false };
        await ingest(value);

        const view = await serverAccessService.getView(compute.id);
        expect(view.servers[0]).toMatchObject({
            status: "REPORTED",
            signIns: [expect.objectContaining({ account: "root", at: new Date("2026-09-25T17:00:00Z") })],
            signInGap: "This Server keeps its journal only until it restarts, so older sign-ins are missing.",
        });
        expect(
            view.keys.map(({ fingerprint, comments, uses }) => ({ fingerprint, comments, uses: uses.length })),
        ).toEqual([
            { fingerprint: ROOT_KEY, comments: ["root@laptop", "ci"], uses: 2 },
            { fingerprint: OTHER_KEY, comments: ["root@laptop"], uses: 1 },
        ]);
        expect(view.keys[0].uses[1]).toEqual({
            nodeId,
            serverName: "test-bed-1",
            account: "deploy",
            file: "/home/deploy/.ssh/authorized_keys",
            from: "10.0.0.0/8",
            command: "",
        });
    });

    it("removes a key through the Agent's work and records the result in the history", async () => {
        const { compute, nodeId, credential, ingest, removal } = await setup();
        await ingest(report("2026-09-25T12:00:00Z", { keys: [key("root", ROOT_KEY), key("root", OTHER_KEY)] }));

        const { removalId, server } = await removal();
        expect(server).toEqual({ id: nodeId, name: "test-bed-1" });
        expect(mocks.verifyTOTP).toHaveBeenCalledWith({
            body: { code: "123456", trustDevice: false },
            headers: expect.any(Headers),
        });
        await expect(serverAccessService.pendingFor(nodeId)).resolves.toEqual({
            id: removalId,
            account: "root",
            fingerprint: ROOT_KEY,
        });
        await expect(removal({ fingerprint: OTHER_KEY })).rejects.toThrow(
            "Another key removal is waiting for this Server.",
        );

        await expect(
            serverAccessService.recordRemovalFor(
                { ...credential, id: crypto.randomUUID() },
                { id: removalId, state: "SUCCEEDED", removed: 1 },
            ),
        ).resolves.toBe(false);
        await expect(
            serverAccessService.recordRemovalFor(credential, {
                id: crypto.randomUUID(),
                state: "SUCCEEDED",
                removed: 1,
            }),
        ).resolves.toBe(false);
        await expect(
            serverAccessService.recordRemovalFor(credential, { id: removalId, state: "SUCCEEDED", removed: 1 }),
        ).resolves.toBe(true);
        await expect(
            serverAccessService.recordRemovalFor(credential, { id: removalId, state: "SUCCEEDED", removed: 1 }),
        ).resolves.toBe(false);
        await expect(serverAccessService.pendingFor(nodeId)).resolves.toBeNull();

        const view = await serverAccessService.getView(compute.id);
        expect(view.removals).toEqual([
            expect.objectContaining({
                id: removalId,
                state: "SUCCEEDED",
                account: "root",
                serverName: "test-bed-1",
                error: null,
            }),
        ]);
        const [entry] = await securityActivityService.list(compute.id);
        expect(entry).toMatchObject({
            action: "server.ssh_key.removed",
            summary: "Removed root's key SHA256:aaaaaaaa…aaaaa",
        });
    });

    it("refuses a removal without the typed account, a current key, a new enough Agent or a valid code", async () => {
        const { nodeId, ingest, removal } = await setup();
        await expect(removal()).rejects.toThrow("Update the Server Agent to remove SSH keys from Fastploy.");
        await ingest(report("2026-09-25T12:00:00Z", { keys: [key("root", ROOT_KEY), key("root", OTHER_KEY)] }));
        await expect(removal({ confirmation: "roo" })).rejects.toThrow("Type root to confirm.");
        await expect(removal({ fingerprint: `SHA256:${"c".repeat(43)}` })).rejects.toThrow(
            "That key is not on the Server any more.",
        );
        await expect(removal({ account: "deploy", confirmation: "deploy" })).rejects.toThrow(
            "That key is not on the Server any more.",
        );
        await expect(
            serverAccessService.requestKeyRemoval({
                computeId: crypto.randomUUID(),
                nodeId,
                account: "root",
                fingerprint: ROOT_KEY,
                confirmation: "root",
                code: "123456",
                session: { userId: "u", email: "e", organizationId: "o", organizationRole: "admin" },
                requestHeaders: new Headers(),
            }),
        ).rejects.toThrow("That Server is not part of this Compute.");
        mocks.verifyTOTP.mockRejectedValue(new Error("invalid"));
        await expect(removal()).rejects.toThrow("That authenticator code is not valid.");
        expect(await dataAccess.client.sshKeyRemoval.count()).toBe(0);
    });

    it("refuses to remove an account's last key while OpenSSH is the only way in", async () => {
        const { compute, ingest, removal } = await setup();
        await ingest(report("2026-09-25T12:00:00Z"));
        // The Server terminal is on by default: it stays a way in.
        await expect(removal()).resolves.toMatchObject({ removalId: expect.any(String) });
        await dataAccess.client.sshKeyRemoval.deleteMany();

        await dataAccess.client.computeSecurityPolicy.upsert({
            where: { computeId: compute.id },
            create: { computeId: compute.id, terminalEnabled: false },
            update: { terminalEnabled: false },
        });
        await expect(removal()).rejects.toThrow("This is root's last SSH key, and OpenSSH is the only way in");

        // A password sign-in over SSH is another way in.
        const withPassword = report("2026-09-25T13:00:00Z");
        withPassword.ssh = { ...withPassword.ssh, passwordAuthentication: "yes", permitRootLogin: "yes" };
        withPassword.accounts = { ...withPassword.accounts, passwordAccounts: ["root"] };
        await ingest(withPassword);
        await expect(removal()).resolves.toMatchObject({ removalId: expect.any(String) });
        await dataAccess.client.sshKeyRemoval.deleteMany();

        // So is a Server where OpenSSH does not run at all: the key opens nothing.
        const sshOff = report("2026-09-25T14:00:00Z");
        sshOff.ssh = { ...sshOff.ssh, active: false };
        await ingest(sshOff);
        await expect(removal()).resolves.toMatchObject({ removalId: expect.any(String) });
    });

    it("gives up on a removal an offline Server never picked up, but takes its late result", async () => {
        const { compute, nodeId, credential, ingest, removal } = await setup();
        await ingest(report("2026-09-25T12:00:00Z"));
        const { removalId } = await removal();

        await serverAccessService.expireRemovals(new Date(Date.now() + KEY_REMOVAL_WAIT_MS - 60_000));
        await expect(serverAccessService.pendingFor(nodeId)).resolves.toMatchObject({ id: removalId });
        await serverAccessService.expireRemovals(new Date(Date.now() + KEY_REMOVAL_WAIT_MS + 1000));
        const expired = await dataAccess.client.sshKeyRemoval.findUniqueOrThrow({ where: { id: removalId } });
        expect(expired).toMatchObject({ state: "EXPIRED", error: expect.stringContaining("Nothing was removed") });
        await expect(serverAccessService.pendingFor(nodeId)).resolves.toBeNull();

        await expect(
            serverAccessService.recordRemovalFor(credential, {
                id: removalId,
                state: "FAILED",
                removed: 0,
                error: "The key is no longer on the Server.",
            }),
        ).resolves.toBe(true);
        const actions = (await securityActivityService.list(compute.id)).map(({ action, summary }) => [
            action,
            summary,
        ]);
        expect(actions).toEqual([
            [
                "server.ssh_key.remove_failed",
                "Could not remove root's key SHA256:aaaaaaaa…aaaaa: The key is no longer on the Server.",
            ],
            [
                "server.ssh_key.remove_expired",
                "Gave up removing root's key SHA256:aaaaaaaa…aaaaa: the Server did not pick it up",
            ],
        ]);
    });

    it("keeps the history a year, pages it, and never stores a secret in the details", async () => {
        const { compute } = await setup();
        const now = new Date();
        const at = (ms: number) => new Date(now.getTime() - ms);
        for (const [summary, when] of [
            ["old", at(SECURITY_ACTIVITY_RETENTION_MS + 1000)],
            ["kept", at(SECURITY_ACTIVITY_RETENTION_MS - 1000)],
            ["newest", at(0)],
        ] as const) {
            await securityActivityService.record({
                computeId: compute.id,
                actor: { type: "API_KEY", userId: "u-1", email: "ada@example.com" },
                action: "security.test",
                summary,
                details: { token: "t", nested: { password: "p", port: 22 }, code: "123456", at: when, keep: [1] },
                at: when,
            });
        }
        expect(
            await securityActivityService.record({
                computeId: compute.id,
                actor: { type: "SYSTEM" },
                action: "a",
                summary: "s",
                dedupeKey: "k",
            }),
        ).toBe(true);
        expect(
            await securityActivityService.record({
                computeId: compute.id,
                actor: { type: "SYSTEM" },
                action: "a",
                summary: "s",
                dedupeKey: "k",
            }),
        ).toBe(false);

        expect(await securityActivityService.prune(now)).toBe(1);
        const [first] = await securityActivityService.list(compute.id, { limit: 1 });
        expect(first.summary).toBe("s");
        const page = await securityActivityService.list(compute.id, { before: first.id });
        expect(page.map(({ summary }) => summary)).toEqual(["newest", "kept"]);
        expect(page[0].actor).toEqual({ type: "API_KEY", name: "ada@example.com (REST API key)" });
        expect(page[0].details).toEqual({ nested: { port: 22 }, at: now.toISOString(), keep: [1] });
    });
});

describe("Security activity paging with PostgreSQL", () => {
    createPrismaTestContext("security-activity-paging");

    it("pages entries of the same instant without skipping or repeating one", async () => {
        const { compute } = await createTestOrganizationAndCompute("paging");
        const instant = new Date("2026-10-23T09:00:00Z");
        for (const summary of ["a", "b", "c", "d", "e"]) {
            await securityActivityService.record({
                computeId: compute.id,
                actor: { type: "SYSTEM" },
                action: "server.sign_in",
                summary,
                at: summary === "e" ? new Date(instant.getTime() - 1000) : instant,
            });
        }
        const seen: string[] = [];
        let before: string | undefined;
        for (;;) {
            const page = await securityActivityService.list(compute.id, { before, limit: 2 });
            if (page.length === 0) break;
            seen.push(...page.map(({ id }) => id));
            before = page.at(-1)?.id;
        }
        const all = await securityActivityService.list(compute.id);
        expect(seen).toEqual(all.map(({ id }) => id));
        expect(new Set(seen).size).toBe(5);
        expect(all.at(-1)?.summary).toBe("e");

        const { compute: other } = await createTestOrganizationAndCompute("paging-other");
        await expect(securityActivityService.list(other.id, { before: all[0].id })).rejects.toThrow(
            "That entry is not in the Security activity any more.",
        );
    });
});
