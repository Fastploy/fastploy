import * as z from "zod";
import { type ContractInput, defineContract } from "@/shared/api/contract";
import { appBranchZodModel, appBuildConfigZodModel } from "@/shared/model/app-build-config.model";
import { appContainerConfigZodModel, preDeployStepZodModel } from "@/shared/model/app-container-config.model";
import { appGitAutomationZodModel, appPreviewsZodModel } from "@/shared/model/app-git-automation.model";
import { appResourceLimitsZodModel } from "@/shared/model/app-resource-limits.model";
import {
    appDockerfileDetectionZodModel,
    appGitBranchesLookupZodModel,
    appSourceInfoInputZodModel,
} from "@/shared/model/app-source-info.model";
import { appVariablesFormZodModel } from "@/shared/model/env-edit.model";
import { healthCheckZodModel } from "@/shared/model/health-check.model";
import { VARIABLE_CHANGE_MAX_BODY_BYTES } from "@/shared/model/variables-api.model";
import { appParams, writeApp } from "../app-resource";
import { githubRepositoryView, projectsKey } from "./projects";

export const appSettingsChanged: NonNullable<ContractInput["invalidates"]> = ({ params }) => [
    ["app", "apps", params?.appId],
    projectsKey(),
];

export const appSetting = <B extends z.ZodType>(path: `/apps/:appId/${string}`, summary: string, body: B) =>
    defineContract({
        surface: "app",
        method: "POST",
        path,
        summary,
        params: appParams,
        body,
        response: z.undefined(),
        access: writeApp,
        invalidates: appSettingsChanged,
    });

const publicKeyResponse = z.object({ publicKey: z.string() });

export const appSettingsContracts = {
    saveAppSource: appSetting(
        "/apps/:appId/source",
        "Where the App comes from: a GitHub repository, a Git URL over HTTPS or SSH, or a container image",
        appSourceInfoInputZodModel,
    ),
    ensureAppGitSshKey: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/git-ssh-key",
        summary: "The App's Git SSH deploy key, made the first time it is asked for",
        params: appParams,
        response: publicKeyResponse,
        access: writeApp,
        invalidates: appSettingsChanged,
    }),
    regenerateAppGitSshKey: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/git-ssh-key/regenerate",
        summary: "Replace the App's Git SSH deploy key; the repository must trust the new one before the next build",
        params: appParams,
        response: publicKeyResponse,
        access: writeApp,
        destructive: true,
        activity: {
            action: "app.git-ssh-key.regenerate",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: () => "Replaced the Git SSH deploy key",
        },
        invalidates: appSettingsChanged,
    }),
    listAppGitBranches: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/git/branches",
        // A POST, since the lookup may carry a Git token, which never goes in a URL. Nothing is saved.
        summary: "The branches of the repository a source names, read with its credentials; nothing is saved",
        params: appParams,
        body: appGitBranchesLookupZodModel,
        response: z.array(z.string()),
        access: writeApp,
    }),
    listAppBranches: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/branches",
        summary: "The branches of the App's own repository, read with the credentials it deploys with",
        params: appParams,
        response: z.array(z.string()),
        access: writeApp,
    }),
    saveAppBranch: appSetting(
        "/apps/:appId/branch",
        "The branch a Git App builds from, and the folder in it a build without a Dockerfile path starts in",
        appBranchZodModel,
    ),
    listAppGitHubRepositories: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/github-repositories",
        summary: "The repositories a GitHub App installation reaches, for the App's source",
        params: appParams,
        query: z.object({ installationId: z.string().uuid() }),
        response: z.array(githubRepositoryView),
        access: writeApp,
    }),
    detectAppDockerfile: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/dockerfile/detect",
        summary: "The Dockerfile a branch of the repository has, if any; nothing is saved",
        params: appParams,
        body: appDockerfileDetectionZodModel,
        response: z.object({ dockerfilePath: z.string().nullable() }),
        access: writeApp,
    }),
    saveAppBuildConfig: appSetting(
        "/apps/:appId/build-config",
        "How a Git App is built: automatically, from a Dockerfile, or by detecting the language",
        appBuildConfigZodModel,
    ),
    saveAppGitAutomation: appSetting(
        "/apps/:appId/git-automation",
        "Whether a GitHub App deploys on push or on a new tag, and the paths a push must change",
        appGitAutomationZodModel,
    ),
    saveAppPreDeployStep: appSetting(
        "/apps/:appId/pre-deploy",
        "The command that runs before each deploy, and whether databases are backed up first; empty removes it",
        preDeployStepZodModel,
    ),
    saveAppContainerConfig: appSetting(
        "/apps/:appId/container",
        "How the App's container starts and stops, and the user it runs as",
        appContainerConfigZodModel,
    ),
    saveAppResourceLimits: appSetting(
        "/apps/:appId/resource-limits",
        "The App's CPU and memory, Replicas, autoscaling and how its Replicas spread",
        appResourceLimitsZodModel,
    ),
    saveAppHealthCheck: appSetting(
        "/apps/:appId/health-check",
        "How Fastploy checks that the App's Replicas are ready",
        healthCheckZodModel,
    ),
    saveAppPreviews: appSetting(
        "/apps/:appId/previews",
        "Turn pull request previews on in a Preview Environment, move them to another, or turn them off",
        appPreviewsZodModel,
    ),
    saveAppPreviewVariables: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/previews/variables",
        summary: "The variables pull request previews get instead of the App's; answers them as stored",
        params: appParams,
        body: appVariablesFormZodModel,
        maxBodyBytes: VARIABLE_CHANGE_MAX_BODY_BYTES,
        response: appVariablesFormZodModel,
        access: writeApp,
        invalidates: appSettingsChanged,
    }),
};
