import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { AppTemplateUtils } from "./app-template.utils";
import databaseExecService from "./database-exec.service";

const PSQL =
    'PGCONNECT_TIMEOUT=10 PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X --no-password -v ON_ERROR_STOP=1 -U "$1" -d "$2" -Atc "$3"';

/** Without opening its network to Fastploy. */
class PostgresExecService {
    async run(app: AppExecutionModel, sql: string, databaseName?: string): Promise<string> {
        if (app.appType !== "POSTGRES") throw new ServiceException("This is available for PostgreSQL only.");
        const database = AppTemplateUtils.getDatabaseModelFromApp(app);
        const command = ["sh", "-c", PSQL, "psql", database.username, databaseName ?? database.databaseName, sql];
        return await databaseExecService.run(app, command);
    }
}

const postgresExecService = new PostgresExecService();
export default postgresExecService;
