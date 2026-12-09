import { createTestApp } from "@/__tests__/app-test.utils";
import { AppExecutionZodModel, AppExtendedWriteZodModel, AppExtendedZodModel } from "./app-extended.model";

const now = new Date(0);
const secrets = {
    gitToken: "git-token",
    containerRegistryPassword: "registry-password",
    dockerBuildArgs: "build-args",
    deployHookIdHash: "webhook-hash",
};
const app = () => ({
    ...createTestApp(),
    ...secrets,
    environment: {
        ...createTestApp().environment,
        compute: { ...createTestApp().environment.compute, agentCredentialHash: "agent-hash" },
    },
    appBasicAuths: [
        { id: "auth-1", appId: "demo-app", username: "admin", password: "basic", createdAt: now, updatedAt: now },
    ],
});

describe("App models", () => {
    it("keeps secrets out of what pages and the REST API send", () => {
        const view = JSON.stringify(AppExtendedZodModel.parse(app()));

        for (const value of [...Object.values(secrets), "agent-hash", "basic"]) expect(view).not.toContain(value);
        expect(view).toContain('"username":"admin"');
    });

    it("keeps the credentials Deployments need, but not the webhook ID hash or agent hash", () => {
        const execution = AppExecutionZodModel.parse(app());

        expect(execution).toMatchObject({
            gitToken: "git-token",
            containerRegistryPassword: "registry-password",
            dockerBuildArgs: "build-args",
        });
        expect(execution.appBasicAuths[0].password).toBe("basic");
        expect(execution).not.toHaveProperty("deployHookIdHash");
        expect(execution.environment.compute).not.toHaveProperty("agentCredentialHash");
    });

    it("does not let REST API writes set the webhook ID hash or request a deletion", () => {
        const write = AppExtendedWriteZodModel.parse({
            ...app(),
            deletionStatus: "PENDING",
            deletionAttempts: 0,
            deletionRequestedAt: now,
        });

        expect(write).not.toHaveProperty("deployHookIdHash");
        expect(write).not.toHaveProperty("deletionStatus");
        expect(write).not.toHaveProperty("deletionAttempts");
        expect(write).not.toHaveProperty("deletionRequestedAt");
        expect(write.gitToken).toBe("git-token");
    });

    it("takes a stop signal by its name, never one the stop hook can't send or a shell command", () => {
        expect(AppExtendedWriteZodModel.parse({ ...app(), stopSignal: "SIGQUIT" }).stopSignal).toBe("SIGQUIT");
        for (const stopSignal of ["SIGKILL", "SIGSTOP", "INT; rm -rf /", "SIGNOPE"])
            expect(AppExtendedWriteZodModel.safeParse({ ...app(), stopSignal }).success).toBe(false);
    });

    it("takes a stop grace period from 1 second to 5 minutes", () => {
        expect(AppExtendedWriteZodModel.parse({ ...app(), stopGracePeriodSeconds: 300 }).stopGracePeriodSeconds).toBe(
            300,
        );
        for (const stopGracePeriodSeconds of [0, 301, 1.5])
            expect(AppExtendedWriteZodModel.safeParse({ ...app(), stopGracePeriodSeconds }).success).toBe(false);
    });
});
