const mocks = vi.hoisted(() => ({ send: vi.fn(), deliverAlert: vi.fn() }));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            alertDelivery: { findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn(), delete: vi.fn() },
            user: { findUnique: vi.fn() },
        },
    },
}));
vi.mock("../platform/email.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../platform/email.service")>()),
    default: { send: mocks.send },
}));
vi.mock("../platform/notification.service", () => ({ default: { deliverAlert: mocks.deliverAlert } }));

import dataAccess from "@/server/adapters/db.client";
import alertDeliveryService from "./alert-delivery.service";

const client = vi.mocked(dataAccess.client, true);
const now = new Date("2026-09-25T12:00:00Z");

function delivery(overrides: Record<string, unknown> = {}, alert: Record<string, unknown> = {}) {
    return {
        id: "delivery-1",
        alertId: "alert-1",
        event: "OPENED",
        recipient: "user-1",
        attempts: 0,
        nextAttemptAt: new Date("2026-09-25T11:59:00Z"),
        sentAt: null,
        lastError: null,
        createdAt: new Date("2026-09-25T11:59:00Z"),
        alert: {
            id: "alert-1",
            organizationId: "org-1",
            kind: "BACKUP_FAILED",
            subjectId: "policy-1",
            subjectName: "Nightly database",
            path: "/backups",
            detail: "The latest Backup failed.",
            openedAt: new Date("2026-09-25T11:58:00Z"),
            resolvedAt: null,
            organization: { name: "Acme" },
            app: {
                id: "app-1",
                name: "db",
                project: { id: "project-1", name: "Shop" },
                environment: { id: "environment-1", name: "Production" },
            },
            compute: { id: "compute-1", name: "internal-compute" },
            ...alert,
        },
        ...overrides,
    };
}

async function send(...due: ReturnType<typeof delivery>[]) {
    client.alertDelivery.findMany.mockResolvedValue(due as never);
    await alertDeliveryService.sendDue();
}

describe("Alert deliveries", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers({ now, toFake: ["Date"] });
        vi.stubEnv("PUBLIC_URL", "https://fastploy.example");
        client.alertDelivery.updateMany.mockResolvedValue({ count: 1 });
        client.user.findUnique.mockResolvedValue({
            email: "owner@example.com",
            banned: false,
            deletedAt: null,
        } as never);
        mocks.send.mockResolvedValue(undefined);
        mocks.deliverAlert.mockResolvedValue(true);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    it("claims each due delivery, emails the recipient, and records it as sent", async () => {
        await send(delivery());

        expect(client.alertDelivery.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { sentAt: null, attempts: { lt: 8 }, nextAttemptAt: { lte: now } },
                orderBy: { createdAt: "asc" },
            }),
        );
        expect(client.alertDelivery.updateMany).toHaveBeenCalledWith({
            where: { id: "delivery-1", sentAt: null, nextAttemptAt: new Date("2026-09-25T11:59:00Z") },
            data: { nextAttemptAt: new Date("2026-09-25T12:05:00Z") },
        });
        const [to, subject, html, text] = mocks.send.mock.calls[0];
        expect(to).toBe("owner@example.com");
        expect(subject).toBe("Backup failed: Nightly database");
        expect(html).toContain('href="https://fastploy.example/backups"');
        expect(text).toContain(
            "App: db\nProject: Shop\nEnvironment: Production\nCompute: internal-compute\nOrganization: Acme",
        );
        expect(client.alertDelivery.update).toHaveBeenCalledWith({
            where: { id: "delivery-1" },
            data: { sentAt: now, attempts: 1, lastError: null },
        });
    });

    it("posts webhook deliveries to their webhook under their own id, and drops them once it stops taking Alerts", async () => {
        await send(delivery({ recipient: "webhook:hook-1" }));
        expect(mocks.deliverAlert).toHaveBeenCalledWith(
            "org-1",
            "hook-1",
            "delivery-1",
            expect.objectContaining({
                event: "alert.opened",
                organization: "Acme",
                app: { id: "app-1", name: "db" },
                compute: { id: "compute-1", name: "internal-compute" },
            }),
        );
        expect(client.alertDelivery.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ sentAt: now }) }),
        );

        mocks.deliverAlert.mockResolvedValue(false);
        await send(delivery({ recipient: "webhook:hook-1" }));
        expect(client.alertDelivery.delete).toHaveBeenCalledWith({ where: { id: "delivery-1" } });
    });

    it("sends nothing another run already claimed", async () => {
        client.alertDelivery.updateMany.mockResolvedValue({ count: 0 });
        await send(delivery());
        expect(mocks.send).not.toHaveBeenCalled();
        expect(client.alertDelivery.update).not.toHaveBeenCalled();
    });

    it("drops deliveries for removed recipients, and an opening that resolved before it went out", async () => {
        client.user.findUnique.mockResolvedValueOnce(null);
        await send(delivery());
        client.user.findUnique.mockResolvedValueOnce({
            email: "x@example.com",
            banned: true,
            deletedAt: null,
        } as never);
        await send(delivery());
        await send(delivery({}, { resolvedAt: new Date("2026-09-25T11:59:30Z") }));
        expect(mocks.send).not.toHaveBeenCalled();
        expect(client.alertDelivery.delete).toHaveBeenCalledTimes(3);
    });

    it("sends a resolution even after the opening went out", async () => {
        await send(delivery({ event: "RESOLVED" }, { resolvedAt: new Date("2026-09-25T11:59:30Z") }));
        expect(mocks.send).toHaveBeenCalledWith(
            "owner@example.com",
            "Resolved: Backup failed: Nightly database",
            expect.any(String),
            expect.any(String),
        );
    });

    it("retries a failed send with doubling back-off and gives up after eight attempts", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.send.mockRejectedValue(new Error("Email delivery failed. Try again later."));

        await send(delivery({ attempts: 2 }));
        expect(client.alertDelivery.update).toHaveBeenCalledWith({
            where: { id: "delivery-1" },
            data: {
                attempts: 3,
                lastError: "Email delivery failed. Try again later.",
                nextAttemptAt: new Date("2026-09-25T12:04:00Z"),
            },
        });
        expect(error).not.toHaveBeenCalled();

        mocks.deliverAlert.mockRejectedValue("socket hang up");
        await send(delivery({ recipient: "webhook:hook-1", attempts: 7 }));
        expect(client.alertDelivery.update).toHaveBeenLastCalledWith({
            where: { id: "delivery-1" },
            data: { attempts: 8, lastError: "socket hang up", nextAttemptAt: new Date("2026-09-25T13:00:00Z") },
        });
        expect(error).toHaveBeenCalledWith("[Alerts] Gave up on delivery delivery-1 after 8 attempts: socket hang up");
        error.mockRestore();
    });

    it("runs one batch at a time", async () => {
        let release = () => {};
        client.alertDelivery.findMany.mockReturnValueOnce(
            new Promise((resolve) => {
                release = () => resolve([] as never);
            }) as never,
        );
        const first = alertDeliveryService.sendDue();
        await alertDeliveryService.sendDue();
        expect(client.alertDelivery.findMany).toHaveBeenCalledOnce();
        release();
        await first;
    });
});
