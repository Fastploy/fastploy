import * as z from "zod";
import { appBuildMethodZodModel } from "@/shared/model/app-source-info.model";

const buildArgsZodModel = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string());

/** Relative, with no `..` segment. */
export function isRepositoryPath(path: string) {
    return !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") && !path.split("/").includes("..");
}

/**
 * A root directory as the build and the GitHub API read it: `./apps//web/` is `apps/web`, and the repository root is
 * null.
 */
export function normalizeRootDirectory(path: string) {
    const folders = path.split("/").filter((folder) => folder && folder !== ".");
    return folders.join("/") || null;
}

export function isDockerStage(target: string) {
    return !target || /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(target);
}

/** A JSON object of argument names to string values, or nothing. */
export function isBuildArgsJson(value: string) {
    if (!value) return true;
    try {
        return buildArgsZodModel.safeParse(JSON.parse(value)).success;
    } catch {
        return false;
    }
}

const repositoryFolder = (message: string) => z.string().trim().default("").refine(isRepositoryPath, message);

/** Shared by the source wizard's Build step and the App's Branch setting. */
export const rootDirectoryZodModel = repositoryFolder("Root directory must be a folder inside the repository.");

/** The branch a Git App builds from, and the folder in it a build without a Dockerfile path starts in. */
export const appBranchZodModel = z.object({
    gitBranch: z.string().trim().min(1, "Choose a branch."),
    rootDirectory: rootDirectoryZodModel,
});

export type AppBranchModel = z.infer<typeof appBranchZodModel>;

export const appBuildConfigZodModel = z
    .object({
        buildMethod: appBuildMethodZodModel,
        dockerfilePath: repositoryFolder("Dockerfile path must be a file inside the repository."),
        dockerBuildContext: repositoryFolder("Build context must be a relative path within the repository."),
        dockerBuildTarget: z.string().trim().default("").refine(isDockerStage, "Enter a Dockerfile stage name."),
        dockerBuildArgs: z
            .string()
            .trim()
            .default("")
            .refine(isBuildArgsJson, "Enter a JSON object with valid argument names and string values."),
    })
    .refine((config) => config.buildMethod !== "DOCKERFILE" || !!config.dockerfilePath, {
        path: ["dockerfilePath"],
        message: "Enter the Dockerfile's path in the repository.",
    });

export type AppBuildConfigModel = z.infer<typeof appBuildConfigZodModel>;
