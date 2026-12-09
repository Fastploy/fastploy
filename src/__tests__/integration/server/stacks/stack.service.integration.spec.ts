vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({
    default: { run: vi.fn(), reconcile: vi.fn() },
}));

import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";

describe("stack.service integration", () => {
    const _ctx = createPrismaTestContext("stack-service");

    it("keeps encrypted build arguments intact during unrelated native App saves", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("secrets");
        const { project, environment } = await createTestProjectAndEnvironment("secrets", organization.id, compute.id);
        const app = await appService.save({
            projectId: project.id,
            environmentId: environment.id,
            name: "build",
            dockerBuildArgs: '{"TOKEN":"secret"}',
        });
        const stored = await appService.getById(app.id);
        expect(stored.dockerBuildArgs).not.toContain("secret");
        await appService.save({ ...stored, memoryLimit: 1024 });
        const updated = await appService.getById(app.id);
        expect(updated.dockerBuildArgs).toBe(stored.dockerBuildArgs);
        expect(CryptoUtils.decrypt(updated.dockerBuildArgs ?? "")).toBe('{"TOKEN":"secret"}');
    });
});
