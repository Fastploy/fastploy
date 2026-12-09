import { accountContracts } from "./account";
import { appContracts } from "./app";
import { backupContracts } from "./app-backups";
import { appChangeContracts } from "./app-changes";
import { deployContracts } from "./app-deploy";
import { jobContracts } from "./app-jobs";
import { runContracts } from "./app-runs";
import { tunnelContracts } from "./app-tunnel";
import { appVariableContracts } from "./app-variables";
import { computeContracts } from "./compute";
import { environmentContracts } from "./environment";
import { projectContracts } from "./project";
import { stackContracts } from "./stack";
import { storageConnectionContracts } from "./storage-connection";
import { variableRequestContracts } from "./variable-request";

/** Its order is the OpenAPI document's, and the order in which `src/api/v1/api-index.ts` matches routes. */
export const v1Contracts = {
    ...accountContracts,
    ...computeContracts,
    ...projectContracts,
    ...environmentContracts,
    ...appContracts,
    ...appVariableContracts,
    ...appChangeContracts,
    ...variableRequestContracts,
    ...stackContracts,
    ...storageConnectionContracts,
    ...deployContracts,
    ...runContracts,
    ...jobContracts,
    ...backupContracts,
    ...tunnelContracts,
};
