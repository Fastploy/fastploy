import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { databaseSizeZodModel } from "@/shared/model/database-size.model";
import { createEnvironmentModel } from "@/shared/model/environment.model";
import { databaseEngines } from "@/shared/model/fastploy-file.model";
import { EnvironmentModel } from "@/shared/model/prisma.model";
import {
    VARIABLE_CHANGE_MAX_BODY_BYTES,
    variableChangeZodModel,
    variableNamesResponseZodModel,
} from "@/shared/model/variables-api.model";

const environmentParams = z.object({ environmentId: z.string() });
const readEnvironment = { kind: "resource", resource: "environment", param: "environmentId", level: "read" } as const;

export const environmentContracts = {
    listEnvironments: defineContract({
        surface: "v1",
        method: "GET",
        path: "/environments",
        summary: "List a Project's Environments, leaving out those being deleted",
        query: z.object({ projectId: z.string() }),
        response: EnvironmentModel.array(),
        access: { kind: "inHandler", reason: "The Project comes from the projectId query parameter." },
    }),
    createEnvironment: defineContract({
        surface: "v1",
        method: "POST",
        path: "/environments",
        summary: "Create an Environment",
        body: createEnvironmentModel.omit({ copyFromEnvironmentId: true }).extend({ projectId: z.string() }),
        response: EnvironmentModel,
        access: {
            kind: "inHandler",
            reason: "Organization admins, with a full-role key that reaches the Project the body names.",
        },
    }),
    listEnvironmentVariables: defineContract({
        surface: "v1",
        method: "GET",
        path: "/environments/:environmentId/variables",
        summary: "List the names of an Environment's shared variables",
        params: environmentParams,
        response: variableNamesResponseZodModel,
        access: readEnvironment,
    }),
    setEnvironmentVariables: defineContract({
        surface: "v1",
        method: "POST",
        path: "/environments/:environmentId/variables",
        summary: "Set or remove shared variables",
        params: environmentParams,
        body: variableChangeZodModel,
        maxBodyBytes: VARIABLE_CHANGE_MAX_BODY_BYTES,
        response: variableNamesResponseZodModel,
        access: {
            kind: "inHandler",
            reason: "Organization admins who may read the Environment, with a key that may deploy to it.",
        },
    }),
    createDatabase: defineContract({
        surface: "v1",
        method: "POST",
        path: "/environments/:environmentId/databases",
        summary:
            "Add a database to an Environment from its template, with generated credentials and default backups, on the version and size chosen (such as 8.4 for MySQL 8.4; null reserves no CPU or memory), else the recommended version and the template's size; on the Server named, one of its Compute's with the Databases role, else on one Fastploy chooses",
        params: environmentParams,
        body: z.object({
            engine: z.enum(Object.keys(databaseEngines) as [keyof typeof databaseEngines]),
            name: z.string().trim().min(1).max(63).optional(),
            version: z.string().trim().min(1).max(32).optional(),
            size: databaseSizeZodModel.partial().optional(),
            server: z.string().trim().min(1).max(253).optional(),
        }),
        response: z.object({
            appId: z.string(),
            name: z.string(),
            version: z.object({ value: z.string(), label: z.string() }).nullable(),
        }),
        access: {
            kind: "inHandler",
            reason: "People who may create Apps in the Environment's Project, with a full-role key that reaches it.",
        },
    }),
    linkZeeliVault: defineContract({
        surface: "v1",
        method: "POST",
        path: "/environments/:environmentId/zeeli-vault",
        summary:
            "Link an Environment to Zeeli Vault through the Organization's installation: the environment named, or the one of the Vault project named like the Project, or the given Vault project, named like the Environment",
        params: environmentParams,
        body: z.object({
            vaultProjectId: z.string().min(1).max(128).optional(),
            vaultEnvironmentId: z.string().min(1).max(128).optional(),
        }),
        response: z.object({ vaultProjectName: z.string(), vaultEnvironmentName: z.string() }),
        access: {
            kind: "inHandler",
            reason: "Organization admins who may read the Environment, with a full-role key that reaches it.",
        },
    }),
};
