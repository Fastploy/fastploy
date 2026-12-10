import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { decodeAppDeploymentSnapshot } from "../deployments/app-deployment.service";
import { dlog } from "../deployments/deployment-logs.service";
import { AppTemplateUtils } from "./app-template.utils";
import postgresExecService from "./postgres-exec.service";

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

/**
 * PostgreSQL reads its password variable only when it makes its data directory, so a changed one is set on the running
 * database before the Deployment that carries it replaces it: the Apps that read the database's reference variable
 * connect with the new one once they are deployed, and the database never refuses its own.
 */
class PostgresPasswordService {
    async follow(deploymentId: string, app: AppExecutionModel): Promise<void> {
        if (app.appType !== "POSTGRES") return;
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId: app.id, id: { not: deploymentId }, status: "APPLIED", encryptedApp: { not: null } },
            orderBy: { createdAt: "desc" },
            select: { encryptedApp: true },
        });
        if (!running) return;
        const before = decodeAppDeploymentSnapshot(running.encryptedApp);
        const was = AppTemplateUtils.getDatabaseModelFromApp(before);
        const now = AppTemplateUtils.getDatabaseModelFromApp(app);
        if (was.password === now.password) return;
        if (was.username !== now.username)
            throw new DeploymentFailedException(
                `${app.name}'s user and password both changed. PostgreSQL makes its user only when it starts empty: change the password alone, deploy, then rename the user in the database.`,
            );
        const sql = `ALTER ROLE ${identifier(now.username)} WITH PASSWORD ${literal(now.password)}`;
        await postgresExecService.run(before, sql).catch((error: unknown) => {
            if (error instanceof ServiceException)
                throw new DeploymentFailedException(
                    `${app.name}'s password changed, and PostgreSQL has to be running and answering to take it. Check that ${app.name} runs, then deploy again.`,
                );
            console.error(`PostgreSQL App ${app.id} refused its new password`, error);
            throw new DeploymentFailedException(
                `PostgreSQL refused ${app.name}'s new password. Check the database's logs, then deploy again.`,
            );
        });
        await dlog(deploymentId, `Set ${now.username}'s new password in PostgreSQL.`);
    }
}

const postgresPasswordService = new PostgresPasswordService();
export default postgresPasswordService;
