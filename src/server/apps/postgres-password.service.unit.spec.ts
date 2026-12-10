const mocks = vi.hoisted(() => ({ run: vi.fn(), decode: vi.fn(), dlog: vi.fn() }));

vi.mock("./postgres-exec.service", () => ({ default: { run: mocks.run } }));
vi.mock("../deployments/app-deployment.service", () => ({ decodeAppDeploymentSnapshot: mocks.decode }));
vi.mock("../deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));

import { createTestApp } from "@/__tests__/app-test.utils";
import dataAccess from "@/server/adapters/db.client";
import { ServiceException } from "@/shared/model/service.exception.model";
import postgresPasswordService from "./postgres-password.service";

const database = (variables: Record<string, string>) =>
    createTestApp({
        name: "db",
        appType: "POSTGRES",
        appPorts: [{ port: 5432, protocol: "TCP" }],
        variables: { POSTGRES_DB: "app", POSTGRES_USER: "owner", POSTGRES_PASSWORD: "old", ...variables },
    } as never);

const running = (variables: Record<string, string> = {}) => {
    const before = database(variables);
    mocks.decode.mockReturnValue(before);
    vi.spyOn(dataAccess.client.appDeployment, "findFirst").mockResolvedValue({ encryptedApp: "sealed" } as never);
    return before;
};

describe("PostgresPasswordService.follow", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.run.mockResolvedValue("");
    });

    it("sets a changed password on the running database, with the running one's user", async () => {
        const before = running();
        await postgresPasswordService.follow("deployment-2", database({ POSTGRES_PASSWORD: "it's new" }));

        expect(dataAccess.client.appDeployment.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ id: { not: "deployment-2" }, status: "APPLIED" }),
            }),
        );
        expect(mocks.run).toHaveBeenCalledExactlyOnceWith(before, `ALTER ROLE "owner" WITH PASSWORD 'it''s new'`);
        expect(mocks.dlog).toHaveBeenCalledWith("deployment-2", "Set owner's new password in PostgreSQL.");
    });

    it("leaves the database alone when the password did not change, on a first deploy, and for other Apps", async () => {
        running();
        await postgresPasswordService.follow("deployment-2", database({}));

        vi.spyOn(dataAccess.client.appDeployment, "findFirst").mockResolvedValue(null);
        await postgresPasswordService.follow("deployment-1", database({ POSTGRES_PASSWORD: "new" }));

        await postgresPasswordService.follow("deployment-3", createTestApp({ appType: "APP" } as never));

        expect(mocks.run).not.toHaveBeenCalled();
    });

    it("fails the Deployment before its rollout when the database cannot take the password", async () => {
        running();
        mocks.run.mockRejectedValueOnce(new ServiceException("Start db and try again."));
        await expect(
            postgresPasswordService.follow("deployment-2", database({ POSTGRES_PASSWORD: "new" })),
        ).rejects.toThrow(
            "db's password changed, and PostgreSQL has to be running and answering to take it. Check that db runs, then deploy again.",
        );

        mocks.run.mockRejectedValueOnce(new Error("ERROR: permission denied"));
        await expect(
            postgresPasswordService.follow("deployment-2", database({ POSTGRES_PASSWORD: "new" })),
        ).rejects.toThrow("PostgreSQL refused db's new password. Check the database's logs, then deploy again.");
    });

    it("refuses a user changed with the password, which PostgreSQL made only when it started empty", async () => {
        running();
        await expect(
            postgresPasswordService.follow(
                "deployment-2",
                database({ POSTGRES_USER: "other", POSTGRES_PASSWORD: "new" }),
            ),
        ).rejects.toThrow("db's user and password both changed.");
        expect(mocks.run).not.toHaveBeenCalled();
    });
});
