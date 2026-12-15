import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { appVariablesFormZodModel, buildVariableNamesFormZodModel } from "@/shared/model/env-edit.model";
import { VARIABLE_CHANGE_MAX_BODY_BYTES } from "@/shared/model/variables-api.model";
import { zeeliVaultSelectionFormZodModel } from "@/shared/model/zeeli-vault.model";
import { appParams, readApp, writeApp } from "../app-resource";
import { appSettingsChanged } from "./app-settings";

export const appVariablesContracts = {
    connectAppToDatabase: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database-connections",
        summary:
            "Connect the App to a database of its Environment: writes the database's reference variable, applied by the App's next deploy",
        params: appParams,
        body: z.object({ databaseAppId: z.string().min(1) }),
        response: z.object({ variable: z.string() }),
        access: writeApp,
        invalidates: appSettingsChanged,
    }),
    saveAppVariables: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/variables",
        summary: "Replace the App's variables with .env text saved at a revision; answers them as stored",
        params: appParams,
        body: appVariablesFormZodModel,
        maxBodyBytes: VARIABLE_CHANGE_MAX_BODY_BYTES,
        response: appVariablesFormZodModel,
        access: writeApp,
        invalidates: appSettingsChanged,
    }),
    saveAppBuildVariableNames: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/build-variable-names",
        summary: "The variables the App's builds read besides those picked automatically; answers the stored list",
        params: appParams,
        body: buildVariableNamesFormZodModel,
        response: buildVariableNamesFormZodModel,
        access: writeApp,
        invalidates: appSettingsChanged,
    }),
    readAppEnvFiles: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/env-files",
        summary:
            "The .env files on the branch of the App's repository, in its root and in the folder the App builds from, with their text",
        params: appParams,
        response: z.array(z.object({ path: z.string(), content: z.string() })),
        access: writeApp,
        // A committed .env file may hold credentials.
        cache: false,
    }),
    listAppReferenceVariables: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/reference-variables",
        summary:
            "What the App's variables can reference, names only: the Environment's shared variables and each other App's variables",
        params: appParams,
        response: z.object({
            shared: z.array(z.string()),
            services: z.array(z.object({ service: z.string(), appName: z.string(), names: z.array(z.string()) })),
        }),
        access: writeApp,
    }),
    listAppZeeliVaultKeys: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/zeeli-vault/keys",
        summary: "The key names, never values, of the Zeeli Vault environment the App's Environment is linked to",
        params: appParams,
        response: z.array(z.string()),
        access: readApp,
    }),
    saveAppZeeliVaultSelection: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/zeeli-vault/selection",
        summary: "Which keys of the linked Zeeli Vault environment the App receives",
        params: appParams,
        body: zeeliVaultSelectionFormZodModel,
        response: z.object({ vaultSelection: z.enum(["ALL", "SELECTED", "NONE"]), vaultKeys: z.array(z.string()) }),
        access: writeApp,
        invalidates: appSettingsChanged,
    }),
};
