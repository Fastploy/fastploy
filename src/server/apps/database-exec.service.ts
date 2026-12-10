import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import runtimeClient from "../runtime/runtime-client";

const EXEC_TIMEOUT_SECONDS = 60;

/** Runs a database's own client in its container, without opening its network to Fastploy. */
class DatabaseExecService {
    async run(app: Pick<AppExecutionModel, "id" | "name" | "appType">, command: string[]): Promise<string> {
        const engine = databaseEngineLabel(app.appType);
        const replica = (await runtimeClient.liveReplicas(app.id)).find(({ ready }) => ready);
        if (!replica) throw new ServiceException(`Start ${app.name} and try again.`);
        const notAnswering = `${engine} did not answer. Check that it is running and try again.`;
        const { stdout, stderr, exit, failed } = await runtimeClient
            .runInContainer(replica, command, EXEC_TIMEOUT_SECONDS)
            .catch((error: unknown) => {
                console.error(`${engine} App ${app.id} did not answer`, error);
                throw new ServiceException(notAnswering);
            });
        if (exit.error) {
            console.error(`${engine} App ${app.id} did not answer: ${exit.error}`);
            throw new ServiceException(notAnswering);
        }
        if (failed) throw new Error(stderr);
        return stdout.trim();
    }
}

const databaseExecService = new DatabaseExecService();
export default databaseExecService;
