import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connect } from "socket.io-client";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import userService from "@/server/auth/user.service";
import userGroupService from "@/server/auth/user-group.service";
import { closeListenConnection } from "@/server/signals/notify";
import { closeHttpServer } from "@/server/utils/http-headers.utils";

const password = "a-long-enough-password-1234";
const REPLICA = "rweb000000001";

/**
 * A member's shell on a Replica, through the real Socket.IO namespace, Better Auth session and LISTEN connection, to
 * the FakeAgent's exec stream.
 */
describe("Replica terminal", () => {
    const ctx = createPrismaTestContext("replica-terminal");
    const db = () => ctx.getDataAccess().client;
    const server = createServer();
    let url: string;
    // Better Auth binds the Prisma client on import, so these load after the test database is in place.
    let auth: typeof import("@/server/auth/better-auth").auth;
    let socketIoServer: typeof import("@/api/socket-io").default;
    let startFakeAgent: typeof import("@/__tests__/fake-agent.utils").startFakeAgent;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        vi.stubEnv("PUBLIC_URL", url);
        vi.stubEnv("BETTER_AUTH_SECRET", "replica-terminal-integration-secret-123456");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "replica-terminal-integration-gateway-key-01");
        ({ auth } = await import("@/server/auth/better-auth"));
        ({ startFakeAgent } = await import("@/__tests__/fake-agent.utils"));
        ({ default: socketIoServer } = await import("@/api/socket-io"));
        socketIoServer.initialize(server);
    });
    afterEach(async () => {
        await fake?.close();
    });
    afterAll(async () => {
        socketIoServer.shutdown();
        await closeHttpServer(server, 100);
        await closeListenConnection();
        vi.unstubAllEnvs();
    });

    async function post(path: string, body: object, cookie = "") {
        const headers = { "content-type": "application/json", origin: url, cookie };
        return auth.handler(
            new Request(`${url}/api/auth/${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
        );
    }

    /** A signed-in member whose group may change the App of a Replica that runs, with a terminal open on it. */
    async function openTerminal() {
        const owner = await userService.registerUser(`owner-${crypto.randomUUID()}@example.com`, password);
        const email = `member-${crypto.randomUUID()}@example.com`;
        const { user: member } = await userService.registerInvitedUser(email, password, { emailVerified: true });
        const organizationId = owner.organization.id;
        const compute = await db().compute.create({
            data: { organizationId, name: "Compute", status: "READY", generation: 2 },
        });
        fake = await startFakeAgent({ computeId: compute.id, servers: 1 });
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organizationId, compute.id);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const serverId = fake.servers[0]?.id ?? "";
        await db().replica.deleteMany({ where: { id: REPLICA } });
        await db().replica.create({
            data: { id: REPLICA, appId: app.id, environmentId: environment.id, serverId, phase: "RUNNING" },
        });
        const group = { name: "Developers", canAccessBackups: false };
        const permission = { projectId: project.id, createApps: false, deleteApps: false, roleAppPermissions: [] };
        await userGroupService.saveWithPermissions(organizationId, {
            ...group,
            roleProjectPermissions: [{ ...permission, readApps: true, writeApps: true }],
        });
        const { id: groupId } = await db().userGroup.findFirstOrThrow({ where: { organizationId, name: group.name } });
        await db().member.create({
            data: {
                id: crypto.randomUUID(),
                organizationId,
                userId: member.id,
                role: "member",
                userGroupId: groupId,
                createdAt: new Date(),
            },
        });
        const signedIn = await post("sign-in/email", { email, password });
        const cookie = signedIn.headers
            .getSetCookie()
            .map((value) => value.split(";")[0])
            .join("; ");

        const running = Promise.withResolvers<never>();
        const exec = vi.fn(() => running.promise);
        for (const agent of fake.servers) agent.streams.exec = exec;
        const socket = connect(`${url}/replica-terminal`, {
            transports: ["websocket"],
            extraHeaders: { origin: url, cookie },
            reconnection: false,
            forceNew: true,
        });
        onTestFinished(() => {
            socket.disconnect();
        });
        const closed = new Promise<string>((resolve) => socket.on("terminalClosed", resolve));
        const disconnected = new Promise<string>((resolve) => socket.on("disconnect", resolve));
        const answer = await socket
            .timeout(10_000)
            .emitWithAck("openTerminal", { replicaId: REPLICA, terminalSessionKey: "shell" });
        expect(answer).toEqual({ status: "success" });
        expect(exec).toHaveBeenCalledOnce();
        await vi.waitFor(async () =>
            expect(await db().activityEvent.findMany({ where: { organizationId, action: "app.shell.open" } })).toEqual([
                expect.objectContaining({
                    actorId: member.id,
                    actorName: email,
                    summary: `Opened a shell in the Replica ${REPLICA}`,
                }),
            ]),
        );
        return {
            organizationId,
            userId: member.id,
            cookie,
            /** A group that may only read the App. */
            demote: () =>
                userGroupService.saveWithPermissions(organizationId, {
                    ...group,
                    id: groupId,
                    roleProjectPermissions: [{ ...permission, readApps: true, writeApps: false }],
                }),
            leaveProject: () =>
                userGroupService.saveWithPermissions(organizationId, {
                    ...group,
                    id: groupId,
                    roleProjectPermissions: [],
                }),
            isOpen: () => socket.connected,
            closesOn: async (lose: () => Promise<unknown>) => {
                await lose();
                await expect(closed).resolves.toBe("shell");
                await disconnected;
            },
        };
    }

    it("stays open through a change that keeps the access, and closes on one that takes it", async () => {
        const terminal = await openTerminal();
        const { default: userSessionService } = await import("@/server/auth/user-session.service");
        const check = vi.spyOn(userSessionService, "getFromHeaders");
        onTestFinished(() => check.mockRestore());
        await userGroupService.saveWithPermissions(terminal.organizationId, {
            name: "Support",
            canAccessBackups: true,
            roleProjectPermissions: [],
        });
        await vi.waitFor(() => expect(check).toHaveResolvedTimes(2), { timeout: 15_000 });
        expect(terminal.isOpen()).toBe(true);

        await terminal.closesOn(terminal.demote);
    });

    it("closes when the person's group leaves the Project", async () => {
        const terminal = await openTerminal();
        await terminal.closesOn(terminal.leaveProject);
    });

    it("closes when the person is removed from the Organization", async () => {
        const terminal = await openTerminal();
        await terminal.closesOn(() => userService.removeMember(terminal.organizationId, terminal.userId));
    });

    it("closes when the person signs out", async () => {
        const terminal = await openTerminal();
        await terminal.closesOn(async () => {
            expect((await post("sign-out", {}, terminal.cookie)).status).toBe(200);
        });
    });
});
