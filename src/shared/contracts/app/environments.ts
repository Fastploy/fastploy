import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { createEnvironmentModel } from "@/shared/model/environment.model";
import { EnvironmentModel } from "@/shared/model/prisma.model";
import { VARIABLE_CHANGE_MAX_BODY_BYTES } from "@/shared/model/variables-api.model";
import { zeeliVaultChoiceZodModel } from "@/shared/model/zeeli-vault.model";
import { projectsKey } from "./projects";

const environmentParams = z.object({ environmentId: z.string() });
const manageEnvironment = {
    kind: "resource",
    resource: "environment",
    param: "environmentId",
    level: "write",
} as const;

const onEnvironment = (action: string, summary: (query: Record<string, unknown>) => string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "environment", id: input.params?.environmentId ?? "" }),
    summary: (input) => summary(input.query ?? {}),
});

export const environmentsContracts = {
    createEnvironment: defineContract({
        surface: "app",
        method: "POST",
        path: "/environments",
        summary:
            "Create an Environment in a Project, or duplicate another of its Environments with copyFromEnvironmentId",
        body: createEnvironmentModel.extend({ projectId: z.string() }),
        response: EnvironmentModel,
        access: { kind: "organization", role: "admin" },
        // A duplicate copies the source's variables and credentials, so who made it is recorded.
        activity: {
            action: "environment.create",
            target: (_input, output) => ({
                type: "environment",
                id: (output as { id?: string } | undefined)?.id ?? "",
            }),
            summary: (input) => {
                const body = input.body as { name?: string; copyFromEnvironmentId?: string } | undefined;
                return body?.copyFromEnvironmentId
                    ? `Duplicated the Environment ${body.copyFromEnvironmentId} as ${String(body.name)}`
                    : `Created the Environment ${String(body?.name)}`;
            },
        },
        invalidates: () => [projectsKey()],
    }),
    setEnvironmentProtection: defineContract({
        surface: "app",
        method: "POST",
        path: "/environments/:environmentId/protection",
        summary: "Turn an Environment's deletion protection on or off",
        params: environmentParams,
        body: z.object({ protected: z.boolean() }),
        response: z.object({ protected: z.boolean() }),
        access: manageEnvironment,
        invalidates: () => [projectsKey()],
    }),
    deleteEnvironment: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/environments/:environmentId",
        summary: "Delete an Environment that has no Apps, confirmed by its name",
        params: environmentParams,
        query: z.object({ confirmationName: z.string().min(1) }),
        response: z.undefined(),
        access: manageEnvironment,
        destructive: true,
        activity: onEnvironment(
            "environment.delete",
            (query) => `Deleted the Environment ${String(query.confirmationName)}`,
        ),
        invalidates: () => [projectsKey()],
    }),
    getSharedVariables: defineContract({
        surface: "app",
        method: "GET",
        path: "/environments/:environmentId/shared-variables",
        summary: "An Environment's shared variables with their values, as .env text",
        params: environmentParams,
        response: z.object({ variables: z.string() }),
        access: manageEnvironment,
    }),
    saveSharedVariables: defineContract({
        surface: "app",
        method: "POST",
        path: "/environments/:environmentId/shared-variables",
        summary: "Replace an Environment's shared variables with .env text",
        params: environmentParams,
        body: z.object({ variables: z.string() }),
        maxBodyBytes: VARIABLE_CHANGE_MAX_BODY_BYTES,
        response: z.undefined(),
        access: manageEnvironment,
        // Every App of the Environment delivers them, so its panel's pending changes and connections change too.
        invalidates: () => [projectsKey(), ["app", "apps"]],
    }),
    connectZeeliVault: defineContract({
        surface: "app",
        method: "POST",
        path: "/environments/:environmentId/zeeli-vault/connect",
        summary: "Start linking an Environment to Zeeli Vault; the browser continues at the returned Vault page",
        params: environmentParams,
        response: z.object({ url: z.string() }),
        access: manageEnvironment,
    }),
    getZeeliVaultChoices: defineContract({
        surface: "app",
        method: "GET",
        path: "/zeeli-vault/choices",
        summary: "The Vault environments the Organization's Zeeli Vault installation reaches, or null when it has none",
        response: z.object({ choices: z.array(zeeliVaultChoiceZodModel).nullable() }),
        access: { kind: "organization", role: "admin" },
    }),
    linkZeeliVault: defineContract({
        surface: "app",
        method: "POST",
        path: "/environments/:environmentId/zeeli-vault",
        summary: "Link an Environment to a Vault environment through the Organization's installation",
        params: environmentParams,
        body: z.object({
            vaultProjectId: z.string().min(1).max(128),
            vaultEnvironmentId: z.string().min(1).max(128),
        }),
        response: z.object({ vaultProjectName: z.string(), vaultEnvironmentName: z.string() }),
        access: manageEnvironment,
        invalidates: () => [projectsKey()],
    }),
    disconnectZeeliVault: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/environments/:environmentId/zeeli-vault",
        summary: "Unlink an Environment from Zeeli Vault; vaultError says when Vault could not be told",
        params: environmentParams,
        response: z.object({ vaultError: z.string().nullable() }),
        access: manageEnvironment,
        destructive: true,
        activity: onEnvironment("environment.zeeliVault.disconnect", () => "Disconnected Zeeli Vault"),
        invalidates: () => [projectsKey()],
    }),
    setZeeliVaultAutoDeploy: defineContract({
        surface: "app",
        method: "POST",
        path: "/environments/:environmentId/zeeli-vault/auto-deploy",
        summary: "Whether a change in the linked Vault environment deploys the Environment's Apps",
        params: environmentParams,
        body: z.object({ autoDeploy: z.boolean() }),
        response: z.object({ autoDeploy: z.boolean() }),
        access: manageEnvironment,
        invalidates: () => [projectsKey()],
    }),
};
