import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import {
    buildVariableChangeZodModel,
    buildVariableNamesResponseZodModel,
    VARIABLE_CHANGE_MAX_BODY_BYTES,
    variableChangeZodModel,
    variableNamesResponseZodModel,
} from "@/shared/model/variables-api.model";

const params = z.object({ appId: z.string() });
/** Previews deploy with their App's Preview variables instead of its own. */
const query = z.object({
    preview: z
        .enum(["true", "false"])
        .default("false")
        .transform((value) => value === "true"),
});
const deployApp = { kind: "resource", resource: "app", param: "appId", level: "deploy" } as const;

export const appVariableContracts = {
    listAppVariables: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/variables",
        summary: "List the names of an App's variables, the names its builds read and the Zeeli Vault keys it receives",
        params,
        query,
        response: variableNamesResponseZodModel.extend({
            /** Null when the App's Environment is not linked to Zeeli Vault, so it receives no Vault keys. */
            vaultSelection: z.string().nullable(),
            vaultKeys: z.array(z.string()),
            ...buildVariableNamesResponseZodModel.shape,
        }),
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    setAppVariables: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/variables",
        summary: "Set or remove an App's variables",
        params,
        query,
        body: variableChangeZodModel,
        maxBodyBytes: VARIABLE_CHANGE_MAX_BODY_BYTES,
        response: variableNamesResponseZodModel,
        access: deployApp,
    }),
    markBuildVariables: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/variables/build",
        summary: "Mark variables Used at build, or unmark them, by name",
        params,
        body: buildVariableChangeZodModel,
        response: buildVariableNamesResponseZodModel,
        access: deployApp,
    }),
};
