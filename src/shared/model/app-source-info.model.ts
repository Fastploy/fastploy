import * as z from "zod";
import { isGitSource } from "@/shared/utils/git-source.utils";

export const appSourceTypeZodModel = z.enum(["GITHUB", "GIT", "GIT_SSH", "CONTAINER"]);
export const appTypeZodModel = z.enum(["APP", "POSTGRES", "MYSQL", "MARIADB", "MONGODB", "CLICKHOUSE", "REDIS"]);
export const appBuildMethodZodModel = z.enum(["AUTOMATIC", "DOCKERFILE", "RAILPACK"]);
export type AppBuildMethod = z.infer<typeof appBuildMethodZodModel>;
/** A stored build method, with anything unknown read as Automatic. */
export const toBuildMethod = (value: string | null | undefined): AppBuildMethod =>
    appBuildMethodZodModel.catch("AUTOMATIC").parse(value);

export const buildMethodLabels: Record<AppBuildMethod, string> = {
    AUTOMATIC: "Automatic",
    DOCKERFILE: "Dockerfile",
    RAILPACK: "Detect language",
};

export const buildMethodDescriptions: Record<AppBuildMethod, string> = {
    AUTOMATIC: "Builds the Dockerfile at the root directory when there is one; otherwise detects the language.",
    DOCKERFILE: "Builds with a Dockerfile from the repository.",
    RAILPACK: "Detects the language and builds it, even when the repository has a Dockerfile.",
};

const gitHttpsUrlRegex = /^https:\/\/[^\s/]+(?::\d+)?(\/[^\s]*)+$/;
const gitHubGitLabDotGitRegex = /^https:\/\/(github\.com|gitlab\.com)\//;
const gitSshScpUrlRegex = /^[^\s@]+@[^\s:]+:[^\s]+$/;
const gitSshUrlRegex = /^ssh:\/\/[^\s@]+@[^\s/]+(?::\d+)?\/[^\s]+$/;
const gitUrlValidationMessage =
    "Must be a valid HTTPS git URL. For GitHub/GitLab the .git suffix is required (e.g. https://github.com/user/repo.git)";
const gitBranchValidationMessage = "Git branch is required.";
const gitUrlValidation = (val: string) => {
    if (!gitHttpsUrlRegex.test(val)) return false;
    if (gitHubGitLabDotGitRegex.test(val) && !val.endsWith(".git")) return false;
    return true;
};
const gitSshUrlValidationMessage =
    "Must be a valid SSH git URL (e.g. git@github.com:user/repo.git or ssh://git@github.com/user/repo.git).";
const gitSshUrlValidation = (val: string) => gitSshScpUrlRegex.test(val) || gitSshUrlRegex.test(val);

const gitRepositoryFields = {
    gitUrl: z.string().trim().refine(gitUrlValidation, gitUrlValidationMessage),
    gitUsername: z.string().trim().nullish(),
    gitToken: z.string().trim().nullish(),
    gitConnectionId: z.string().trim().nullish(),
};

const githubRepositoryFields = {
    githubAppInstallationId: z.string().uuid(),
    githubRepositoryId: z.string().regex(/^\d+$/),
    githubRepositoryOwner: z.string().trim().min(1),
    githubRepositoryName: z.string().trim().min(1),
};

export const appSourceInfoGitZodModel = z.object({
    ...gitRepositoryFields,
    gitBranch: z.string().trim().min(1, gitBranchValidationMessage),
    buildMethod: appBuildMethodZodModel.default("AUTOMATIC"),
    dockerfilePath: z.string().trim().nullish(),
    rootDirectory: z.string().trim().nullish(),
});

export const appSourceInfoGitHubZodModel = z.object({
    ...githubRepositoryFields,
    gitBranch: z.string().trim().min(1, gitBranchValidationMessage),
    buildMethod: appBuildMethodZodModel.default("AUTOMATIC"),
    dockerfilePath: z.string().trim().nullish(),
    rootDirectory: z.string().trim().nullish(),
});

export const appSourceInfoGitSshZodModel = z.object({
    gitUrl: z.string().trim().refine(gitSshUrlValidation, gitSshUrlValidationMessage),
    gitBranch: z.string().trim().min(1, gitBranchValidationMessage),
    buildMethod: appBuildMethodZodModel.default("AUTOMATIC"),
    dockerfilePath: z.string().trim().nullish(),
    rootDirectory: z.string().trim().nullish(),
});

export const appGitBranchesLookupZodModel = z.discriminatedUnion("sourceType", [
    z.object({
        ...githubRepositoryFields,
        sourceType: z.literal("GITHUB"),
    }),
    z.object({
        ...gitRepositoryFields,
        sourceType: z.literal("GIT"),
    }),
    z.object({
        sourceType: z.literal("GIT_SSH"),
        gitUrl: z.string().trim().refine(gitSshUrlValidation, gitSshUrlValidationMessage),
    }),
]);
export type AppGitBranchesLookupModel = z.infer<typeof appGitBranchesLookupZodModel>;

export const appDockerfileDetectionZodModel = z.discriminatedUnion("sourceType", [
    z.object({
        ...githubRepositoryFields,
        sourceType: z.literal("GITHUB"),
        gitUrl: z.string().trim().refine(gitUrlValidation, gitUrlValidationMessage),
        gitBranch: z.string().trim().min(1, gitBranchValidationMessage),
    }),
    z.object({
        ...gitRepositoryFields,
        sourceType: z.literal("GIT"),
        gitBranch: z.string().trim().min(1, gitBranchValidationMessage),
    }),
    z.object({
        sourceType: z.literal("GIT_SSH"),
        gitUrl: z.string().trim().refine(gitSshUrlValidation, gitSshUrlValidationMessage),
        gitBranch: z.string().trim().min(1, gitBranchValidationMessage),
    }),
]);
export type AppDockerfileDetectionModel = z.infer<typeof appDockerfileDetectionZodModel>;

export const appSourceInfoContainerZodModel = z.object({
    containerImageSource: z.string().trim(),
    containerRegistryConnectionId: z.string().trim().nullish(),
    containerRegistryUsername: z.string().trim().nullish(),
    containerRegistryPassword: z.string().trim().nullish(),
});

export const appSourceInfoInputZodModel = z
    .object({
        sourceType: appSourceTypeZodModel,
        buildMethod: appBuildMethodZodModel.default("AUTOMATIC"),
        containerImageSource: z.string().nullish(),
        containerRegistryConnectionId: z.string().nullish(),
        containerRegistryUsername: z.string().nullish(),
        containerRegistryPassword: z.string().nullish(),

        gitUrl: z.string().trim().nullish(),
        gitBranch: z.string().trim().nullish(),
        gitUsername: z.string().trim().nullish(),
        gitToken: z.string().trim().nullish(),
        gitConnectionId: z.string().nullish(),
        githubAppInstallationId: z.string().nullish(),
        githubRepositoryId: z.string().nullish(),
        githubRepositoryOwner: z.string().trim().nullish(),
        githubRepositoryName: z.string().trim().nullish(),
        dockerfilePath: z.string().trim().nullish(),
        rootDirectory: z.string().trim().nullish(),
    })
    .superRefine((val, ctx) => {
        if (val.sourceType === "GIT" && val.gitUrl && !gitUrlValidation(val.gitUrl)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["gitUrl"],
                message: gitUrlValidationMessage,
            });
        }
        if (val.sourceType === "GIT_SSH" && val.gitUrl && !gitSshUrlValidation(val.gitUrl)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["gitUrl"],
                message: gitSshUrlValidationMessage,
            });
        }
        if (isGitSource(val.sourceType) && !val.gitBranch) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["gitBranch"],
                message: gitBranchValidationMessage,
            });
        }
        if (isGitSource(val.sourceType) && val.buildMethod === "DOCKERFILE" && !val.dockerfilePath) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["dockerfilePath"],
                message: "Path to Dockerfile is required when using the Dockerfile build method.",
            });
        }
    });
export type AppSourceInfoInputModel = z.infer<typeof appSourceInfoInputZodModel>;
