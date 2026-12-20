const mocks = vi.hoisted(() => ({
    probes: vi.fn(),
    webhookDeliveries: vi.fn(),
    alerts: vi.fn(),
    sessions: vi.fn(),
    verifications: vi.fn(),
    backupRuns: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            serverReachabilityProbe: { deleteMany: mocks.probes },
            gitHubWebhookDelivery: { deleteMany: mocks.webhookDeliveries },
            alert: { deleteMany: mocks.alerts },
            session: { deleteMany: mocks.sessions },
            verification: { deleteMany: mocks.verifications },
            backupRun: { deleteMany: mocks.backupRuns },
        },
    },
}));

import { pruneExpiredRecords } from "./record-retention.utils";

const now = new Date("2026-12-12T12:00:00.000Z");

it("deletes day-old probes, month-old finished webhook deliveries, resolved Alerts and Backup history, and expired sign-ins", async () => {
    for (const [count, mock] of Object.values(mocks).entries()) mock.mockResolvedValue({ count: count + 1 });

    await expect(pruneExpiredRecords(now)).resolves.toEqual({
        probes: 1,
        webhookDeliveries: 2,
        alerts: 3,
        sessions: 4,
        verifications: 5,
        backupRuns: 6,
    });

    expect(mocks.probes).toHaveBeenCalledWith({ where: { sentAt: { lt: new Date("2026-12-11T12:00:00.000Z") } } });
    expect(mocks.webhookDeliveries).toHaveBeenCalledWith({
        where: { createdAt: { lt: new Date("2026-11-12T12:00:00.000Z") }, status: { not: "PROCESSING" } },
    });
    expect(mocks.alerts).toHaveBeenCalledWith({ where: { resolvedAt: { lt: new Date("2026-11-12T12:00:00.000Z") } } });
    expect(mocks.sessions).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
    expect(mocks.verifications).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
    const monthAgo = new Date("2026-11-12T12:00:00.000Z");
    expect(mocks.backupRuns).toHaveBeenCalledWith({
        where: {
            OR: [
                { status: { in: ["FAILED", "CANCELLED"] }, createdAt: { lt: monthAgo }, artifact: { is: null } },
                {
                    artifact: {
                        is: { deletedAt: { lt: monthAgo }, restoreRuns: { none: {} }, childArtifacts: { none: {} } },
                    },
                },
            ],
        },
    });
});
