import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import dataAccess from "@/server/adapters/db.client";
import systemUpdateService from "@/server/compute/system-update.service";
import { required } from "@/shared/utils/required.utils";

describe("System updates with PostgreSQL", () => {
    createPrismaTestContext("system-updates");

    async function enrolledServer() {
        const { compute } = await createTestOrganizationAndCompute("updates");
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
                agentVersion: "0.3.0",
                lastSeenAt: new Date(),
            },
        });
        await dataAccess.client.serverSecurityReport.create({
            data: {
                nodeId,
                facts: securityReportAsJson(cleanSecurityReport()),
                collectedAt: new Date(),
                receivedAt: new Date(),
            },
        });
        return { compute, nodeId };
    }

    it("runs an install on a Server from start to finish, one run at a time", async () => {
        const { compute, nodeId } = await enrolledServer();

        await systemUpdateService.start(compute.id, "UPDATE_SECURITY", null, "owner@example.com");
        await expect(systemUpdateService.start(compute.id, "RESTART", null, "owner@example.com")).rejects.toThrow(
            "A system update is already running on this Compute.",
        );
        await expect(systemUpdateService.operationFor(nodeId)).resolves.toBeNull();

        await systemUpdateService.advanceRuns();
        const operation = required(await systemUpdateService.operationFor(nodeId));
        expect(operation.action).toBe("UPDATE_SECURITY");

        await expect(
            systemUpdateService.recordOperationFor(nodeId, { id: operation.id, state: "SUCCEEDED", output: "Done" }),
        ).resolves.toBe(true);
        await systemUpdateService.advanceRuns();

        const view = await systemUpdateService.getView(compute.id);
        expect(view.runs).toEqual([
            expect.objectContaining({
                trigger: "MANUAL",
                requestedByEmail: "owner@example.com",
                state: "COMPLETED",
                steps: [expect.objectContaining({ serverName: "test-bed-1", state: "DONE", output: "Done" })],
            }),
        ]);
        await expect(systemUpdateService.isRunning(compute.id)).resolves.toBe(false);
    });

    it("starts one run per window, and skips a restart the Server does not need", async () => {
        const { compute } = await enrolledServer();
        await dataAccess.client.computeSecurityPolicy.create({
            data: { computeId: compute.id, restartDay: 0, restartHour: 3, timeZone: "UTC" },
        });
        const inWindow = new Date("2026-09-27T03:30:00Z");

        await systemUpdateService.startDueWindows(inWindow);
        await systemUpdateService.startDueWindows(new Date("2026-09-27T04:00:00Z"));

        const runs = await dataAccess.client.systemUpdateRun.findMany({
            where: { computeId: compute.id },
            include: { steps: true },
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ trigger: "WINDOW", windowStart: new Date("2026-09-27T03:00:00Z") });
        expect(runs[0].steps.map(({ action }) => action)).toEqual(["RESTART_IF_NEEDED"]);

        // Steps start their clock when they are created, so they advance on the real clock.
        await systemUpdateService.advanceRuns();
        await systemUpdateService.advanceRuns();
        const [finished] = (await systemUpdateService.getView(compute.id)).runs;
        expect(finished).toMatchObject({ state: "COMPLETED", steps: [expect.objectContaining({ state: "SKIPPED" })] });
    });
});
