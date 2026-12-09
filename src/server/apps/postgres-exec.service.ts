import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import runtimeClient from "../runtime/runtime-client";
import { AppTemplateUtils } from "./app-template.utils";

const EXEC_TIMEOUT_SECONDS = 60;
const PSQL =
    'PGCONNECT_TIMEOUT=10 PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X --no-password -v ON_ERROR_STOP=1 -U "$1" -d "$2" -Atc "$3"';

/** Without opening its network to Fastploy. */
class PostgresExecService {
    async run(app: AppExecutionModel, sql: string, databaseName?: string): Promise<string> {
        if (app.appType !== "POSTGRES") throw new ServiceException("This is available for PostgreSQL only.");
        const database = AppTemplateUtils.getDatabaseModelFromApp(app);
        const replica = (await runtimeClient.liveReplicas(app.id)).find(({ ready }) => ready);
        if (!replica) throw new ServiceException(`Start ${app.name} and try again.`);
        const command = ["sh", "-c", PSQL, "psql", database.username, databaseName ?? database.databaseName, sql];
        const { stdout, stderr, exit, failed } = await runtimeClient
            .runInContainer(replica, command, EXEC_TIMEOUT_SECONDS)
            .catch((error: unknown) => {
                console.error(`PostgreSQL App ${app.id} did not answer`, error);
                throw new ServiceException("PostgreSQL did not answer. Check that it is running and try again.");
            });
        if (exit.error) {
            console.error(`PostgreSQL App ${app.id} did not answer: ${exit.error}`);
            throw new ServiceException("PostgreSQL did not answer. Check that it is running and try again.");
        }
        if (failed) throw new Error(stderr);
        return stdout.trim();
    }
}

const postgresExecService = new PostgresExecService();
export default postgresExecService;
