import { randomUUID } from "node:crypto";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { renameFormerSnapshotNames } from "@/server/deployments/former-snapshot-names.utils";
import { CryptoUtils } from "@/server/utils/crypto.utils";

describe("renaming the former names in Deployments' settings", () => {
    const ctx = createPrismaTestContext("former-snapshot-names");

    it("rewrites each snapshot with former names once, and leaves current, forgotten and unreadable ones", async () => {
        const db = ctx.getDataAccess().client;
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { organization, compute } = await createTestOrganizationAndCompute("names");
        const { project, environment } = await createTestProjectAndEnvironment("names", organization.id, compute.id);
        const app = await db.app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const updatedAt = new Date("2026-11-01T00:00:00Z");
        const deploy = async (encryptedApp: string | null) => {
            const id = randomUUID();
            await db.appDeployment.create({
                data: {
                    id,
                    appId: app.id,
                    status: "APPLIED",
                    trigger: "deploy",
                    forceBuild: false,
                    encryptedApp,
                    updatedAt,
                },
            });
            return id;
        };
        const stored = (id: string) => db.appDeployment.findUniqueOrThrow({ where: { id } });
        const former = await deploy(CryptoUtils.encrypt(JSON.stringify({ routes: [], containerCommand: "node a.js" })));
        const [current, forgotten, unreadable] = [
            CryptoUtils.encrypt(JSON.stringify({ domains: [], startCommand: null })),
            null,
            "not a ciphertext",
        ];
        const others = [await deploy(current), await deploy(forgotten), await deploy(unreadable)];

        await expect(renameFormerSnapshotNames()).resolves.toBe(1);

        const renamed = await stored(former);
        expect(JSON.parse(CryptoUtils.decrypt(renamed.encryptedApp ?? ""))).toEqual({
            domains: [],
            entrypoint: "node a.js",
            startCommand: null,
        });
        expect(renamed.updatedAt).toEqual(updatedAt);
        for (const [index, encryptedApp] of [current, forgotten, unreadable].entries())
            expect((await stored(others[index])).encryptedApp).toBe(encryptedApp);
        expect(warn).toHaveBeenCalledOnce();
        await expect(renameFormerSnapshotNames()).resolves.toBe(0);
    });
});
