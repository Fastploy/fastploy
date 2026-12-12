import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import serverTerminalService, { TERMINAL_CONNECT_MS } from "@/server/compute/server-terminal.service";
import type { UserSession } from "@/shared/model/sim-session.model";

const mocks = vi.hoisted(() => ({ verifyTOTP: vi.fn() }));
vi.mock("@/server/auth/better-auth", () => ({ auth: { api: { verifyTOTP: mocks.verifyTOTP } } }));

describe("Server terminal with PostgreSQL", () => {
    createPrismaTestContext("server-terminal");

    beforeEach(() => {
        mocks.verifyTOTP.mockReset();
        mocks.verifyTOTP.mockResolvedValue({ token: "session" });
    });

    async function setup({ twoFactorEnabled = true, capabilities = ["terminal", "workloads"] } = {}) {
        const { organization, compute } = await createTestOrganizationAndCompute("terminal");
        const email = `admin-${crypto.randomUUID()}@example.com`;
        const user = await dataAccess.client.user.create({
            data: { id: crypto.randomUUID(), name: email, email, emailVerified: true, twoFactorEnabled },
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
                agentVersion: "0.68.0",
                capabilities,
            },
        });
        const session: UserSession = {
            userId: user.id,
            email,
            organizationId: organization.id,
            organizationRole: "admin",
        };
        const open = (overrides: { reason?: string; code?: string; nodeId?: string } = {}) =>
            serverTerminalService.open({
                computeId: compute.id,
                nodeId: overrides.nodeId ?? nodeId,
                reason: overrides.reason ?? "  Check why the disk is filling up  ",
                code: overrides.code ?? "123456",
                session,
                requestHeaders: new Headers(),
            });
        return { compute, nodeId, session, open };
    }

    it("opens a session for a reason and a code, lets its own Server connect once, then records how it ended", async () => {
        const { compute, nodeId, session, open } = await setup();

        const { sessionId } = await open();
        expect(mocks.verifyTOTP).toHaveBeenCalledWith({
            body: { code: "123456", trustDevice: false },
            headers: expect.any(Headers),
        });
        await expect(serverTerminalService.pendingFor(nodeId)).resolves.toEqual({ id: sessionId });
        await expect(serverTerminalService.browserMayAttach(sessionId, session)).resolves.toBe(true);
        await expect(
            serverTerminalService.browserMayAttach(sessionId, { ...session, organizationId: crypto.randomUUID() }),
        ).resolves.toBe(false);

        await expect(serverTerminalService.activate(crypto.randomUUID(), sessionId)).resolves.toBe(false);
        await expect(serverTerminalService.activate(nodeId, sessionId)).resolves.toBe(true);
        await expect(serverTerminalService.activate(nodeId, sessionId)).resolves.toBe(false);
        await expect(serverTerminalService.pendingFor(nodeId)).resolves.toBeNull();

        await serverTerminalService.finish(sessionId, "The browser closed the terminal.", {
            text: '{"version":2}\n[0,"o","hi"]\n',
            truncated: false,
        });
        await expect(serverTerminalService.browserMayAttach(sessionId, session)).resolves.toBe(false);
        await expect(serverTerminalService.getRecording(compute.id, sessionId)).resolves.toBe(
            '{"version":2}\n[0,"o","hi"]\n',
        );
        // What the Server's shell printed is stored encrypted.
        const stored = await dataAccess.client.serverTerminalSession.findUniqueOrThrow({ where: { id: sessionId } });
        expect(stored.recording).toMatch(/^v1:/);

        const view = await serverTerminalService.getView(compute.id);
        expect(view).toMatchObject({ enabled: true, servers: [{ id: nodeId, name: "test-bed-1" }] });
        expect(view.sessions).toEqual([
            expect.objectContaining({
                id: sessionId,
                serverName: "test-bed-1",
                userEmail: session.email,
                reason: "Check why the disk is filling up",
                state: "ENDED",
                endReason: "The browser closed the terminal.",
                hasRecording: true,
                recordingTruncated: false,
            }),
        ]);

        const audit = await dataAccess.client.platformAuditEvent.findMany({
            where: { targetId: sessionId },
            orderBy: { createdAt: "asc" },
            select: { action: true, actorUserId: true, reason: true },
        });
        expect(audit).toEqual([
            { action: "server.terminal.open", actorUserId: session.userId, reason: null },
            {
                action: "server.terminal.close",
                actorUserId: session.userId,
                reason: "The browser closed the terminal.",
            },
        ]);
    });

    it("refuses without a reason, two-factor authentication, an Agent that opens terminals, or while turned off", async () => {
        const { compute, open } = await setup();
        await expect(open({ reason: "short" })).rejects.toThrow("Give a reason between 8 and 500 characters.");
        await expect(open({ nodeId: crypto.randomUUID() })).rejects.toThrow("That Server is not part of this Compute.");

        await serverTerminalService.setEnabled(compute.id, false);
        await expect(open()).rejects.toThrow("The Server terminal is turned off for this Compute.");
        await expect(serverTerminalService.getView(compute.id)).resolves.toMatchObject({ enabled: false });

        await expect((await setup({ twoFactorEnabled: false })).open()).rejects.toThrow(
            "Turn on two-factor authentication",
        );
        // An Agent that never said it opens terminals would end the session at once, so none is offered.
        const without = await setup({ capabilities: ["workloads", "volumes"] });
        await expect(without.open()).rejects.toThrow("This Server's Agent can't open a terminal yet.");
        await expect(serverTerminalService.getView(without.compute.id)).resolves.toMatchObject({ servers: [] });
        expect(mocks.verifyTOTP).not.toHaveBeenCalled();
    });

    it("stops accepting codes after five wrong ones in fifteen minutes", async () => {
        const { open } = await setup();
        mocks.verifyTOTP.mockRejectedValue(new Error("INVALID_CODE"));
        for (let attempt = 0; attempt < 5; attempt++) {
            await expect(open()).rejects.toThrow("That authenticator code is not valid.");
        }
        mocks.verifyTOTP.mockResolvedValue({ token: "session" });
        await expect(open()).rejects.toThrow("Too many verification attempts. Try again in 15 minutes.");
        expect(mocks.verifyTOTP).toHaveBeenCalledTimes(5);
    });

    it("ends sessions the Server never connected to, which no longer have a recording", async () => {
        const { compute, nodeId, open } = await setup();
        const { sessionId } = await open();

        await serverTerminalService.expireUnconnected(new Date(Date.now() + TERMINAL_CONNECT_MS + 1000));

        await expect(serverTerminalService.activate(nodeId, sessionId)).resolves.toBe(false);
        await expect(serverTerminalService.pendingFor(nodeId)).resolves.toBeNull();
        await expect(serverTerminalService.getView(compute.id)).resolves.toMatchObject({
            sessions: [
                { id: sessionId, state: "ENDED", endReason: "The Server did not connect.", hasRecording: false },
            ],
        });
        await expect(serverTerminalService.getRecording(compute.id, sessionId)).rejects.toThrow(
            "This session has no recording.",
        );
    });
});
