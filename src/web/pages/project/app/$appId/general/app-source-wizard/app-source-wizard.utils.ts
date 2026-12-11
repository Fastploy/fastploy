import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type {
    AppBuildMethod,
    AppGitBranchesLookupModel,
    AppSourceInfoInputModel,
} from "@/shared/model/app-source-info.model";
import { leavesCredentialHost } from "@/shared/utils/source-credentials.utils";
import { defaultDockerfilePath, type SourceType, type StepId, sourceTypeLabels } from "./types";

const stepTitles: Record<Exclude<StepId, "summary">, string> = {
    source: "Where does this App come from?",
    "github-repository": "Choose a GitHub repository",
    "git-url": "Connect a Git HTTPS repository",
    "ssh-url": "Connect a Git SSH repository",
    branch: "Choose a branch",
    build: "Choose how to build",
    "container-image": "Choose a container image",
    variables: "Add variables",
};

export function getStepTitle(step: StepId, sourceType: AppSourceInfoInputModel["sourceType"]) {
    return step === "summary" ? `Review ${sourceTypeLabels[sourceType]} source` : stepTitles[step];
}

const stepDescriptions: Partial<Record<StepId, string>> = {
    summary: "Save only to configure the App first, or save and deploy it now.",
    variables: "Set them now so the first deploy starts with them.",
};

export function getStepDescription(step: StepId) {
    return stepDescriptions[step] ?? "Fastploy builds or runs the App from this source.";
}

/** What each step still needs before the wizard can continue. */
const incompleteSteps: Partial<Record<StepId, (formData: AppSourceInfoInputModel, publicKey?: string) => boolean>> = {
    "github-repository": (formData) => !formData.githubAppInstallationId || !formData.githubRepositoryId,
    "git-url": (formData) => !formData.gitUrl?.trim(),
    "ssh-url": (formData, publicKey) => !formData.gitUrl?.trim() || !publicKey,
    branch: (formData) => !formData.gitBranch,
    build: (formData) => formData.buildMethod === "DOCKERFILE" && !formData.dockerfilePath?.trim(),
    "container-image": (formData) => !formData.containerImageSource?.trim(),
};

/**
 * Whether the step's username still needs a password: the saved one belongs to the App's saved host, so another host
 * asks for its own.
 */
export function needsPassword(
    step: StepId,
    formData: AppSourceInfoInputModel,
    saved: Pick<AppExtendedModel, "gitUrl" | "containerImageSource">,
) {
    if (step === "git-url")
        return (
            !formData.gitConnectionId &&
            !!formData.gitUsername?.trim() &&
            !formData.gitToken?.trim() &&
            leavesCredentialHost("git", saved, formData)
        );
    return (
        step === "container-image" &&
        !!formData.containerRegistryUsername?.trim() &&
        !formData.containerRegistryPassword?.trim() &&
        leavesCredentialHost("registry", saved, formData)
    );
}

/** Continue waits for any running lookup, and for the current step to be complete. */
export function isNextDisabled(
    step: StepId,
    formData: AppSourceInfoInputModel,
    publicKey: string | undefined,
    lookups: boolean[],
) {
    return lookups.includes(true) || (incompleteSteps[step]?.(formData, publicKey) ?? false);
}

const sourceSteps: Record<SourceType, StepId> = {
    GITHUB: "github-repository",
    GIT: "git-url",
    GIT_SSH: "ssh-url",
    CONTAINER: "container-image",
};

const followingSteps: Partial<Record<StepId, StepId>> = {
    "github-repository": "branch",
    "git-url": "branch",
    "ssh-url": "branch",
    variables: "summary",
};

/** The step Continue opens; undefined where the step moves on by itself or saves. */
export function getNextStep(
    step: StepId,
    sourceType: AppSourceInfoInputModel["sourceType"],
    includeVariables: boolean,
): StepId | undefined {
    if (step === "source") return sourceSteps[sourceType];
    if (step === "build" || step === "container-image") return includeVariables ? "variables" : "summary";
    return followingSteps[step];
}

const emptySources: Record<SourceType, AppSourceInfoInputModel> = {
    GIT: {
        sourceType: "GIT",
        buildMethod: "AUTOMATIC",
        gitUrl: "",
        gitBranch: "",
        gitUsername: "",
        gitToken: "",
        gitConnectionId: "",
        dockerfilePath: defaultDockerfilePath,
    },
    GITHUB: {
        sourceType: "GITHUB",
        buildMethod: "AUTOMATIC",
        githubAppInstallationId: "",
        githubRepositoryId: "",
        githubRepositoryOwner: "",
        githubRepositoryName: "",
        gitUrl: "",
        gitBranch: "",
        dockerfilePath: defaultDockerfilePath,
    },
    GIT_SSH: {
        sourceType: "GIT_SSH",
        buildMethod: "AUTOMATIC",
        gitUrl: "",
        gitBranch: "",
        dockerfilePath: defaultDockerfilePath,
    },
    CONTAINER: {
        sourceType: "CONTAINER",
        buildMethod: "AUTOMATIC",
        containerImageSource: "",
        containerRegistryConnectionId: "",
        containerRegistryUsername: "",
        containerRegistryPassword: "",
        dockerfilePath: defaultDockerfilePath,
    },
};

/** Choosing another source type starts that source empty; choosing the same one keeps the entries. */
export function resetForSourceType(current: AppSourceInfoInputModel, sourceType: SourceType): AppSourceInfoInputModel {
    return sourceType === current.sourceType ? current : { ...emptySources[sourceType] };
}

export function toSourceInput(app: AppExtendedModel): AppSourceInfoInputModel {
    const sourceType = app.appType === "APP" ? (app.sourceType as SourceType) : "CONTAINER";
    return {
        sourceType,
        ...getSourceCredentials(app),
        buildMethod: (app.buildMethod as AppBuildMethod | undefined) ?? "AUTOMATIC",
        containerImageSource: app.containerImageSource ?? "",
        gitUrl: app.gitUrl ?? "",
        gitBranch: app.gitBranch ?? "",
        githubAppInstallationId: app.githubAppInstallationId ?? "",
        githubRepositoryId: app.githubRepositoryId ?? "",
        githubRepositoryOwner: app.githubRepositoryOwner ?? "",
        githubRepositoryName: app.githubRepositoryName ?? "",
        dockerfilePath: app.dockerfilePath ?? defaultDockerfilePath,
        rootDirectory: app.rootDirectory ?? "",
    };
}

/** Stored passwords and tokens never reach the page: the form starts empty and keeps them unless one is typed. */
function getSourceCredentials(app: AppExtendedModel) {
    return {
        containerRegistryConnectionId: app.containerRegistryConnectionId ?? "",
        containerRegistryUsername: app.containerRegistryUsername ?? "",
        containerRegistryPassword: "",
        gitUsername: app.gitUsername ?? "",
        gitToken: "",
        gitConnectionId: app.gitConnectionId ?? "",
    };
}

/** Credentials are asked for once there is a repository URL or an image to use them with. */
export function getCredentialFieldsShown(formData: AppSourceInfoInputModel) {
    return {
        git: formData.sourceType === "GIT" && Boolean(formData.gitUrl?.trim()),
        registry: formData.sourceType === "CONTAINER" && Boolean(formData.containerImageSource?.trim()),
    };
}

/**
 * How the image is pulled: a chosen Registry connection's id, `manual` for credentials entered for this App (a
 * null id, or a username without an id), or `auto` for the connection that matches the image best at each deploy.
 */
export function registryChoice({
    containerRegistryConnectionId: id,
    containerRegistryUsername: username,
}: Pick<AppSourceInfoInputModel, "containerRegistryConnectionId" | "containerRegistryUsername">) {
    if (id) return id;
    return id === null || username ? "manual" : "auto";
}

export function getGitLookupInput(formData: AppSourceInfoInputModel): AppGitBranchesLookupModel {
    if (formData.sourceType === "GITHUB") {
        return {
            sourceType: "GITHUB",
            githubAppInstallationId: formData.githubAppInstallationId ?? "",
            githubRepositoryId: formData.githubRepositoryId ?? "",
            githubRepositoryOwner: formData.githubRepositoryOwner ?? "",
            githubRepositoryName: formData.githubRepositoryName ?? "",
        };
    }
    if (formData.sourceType === "GIT") {
        return {
            sourceType: "GIT",
            gitUrl: formData.gitUrl ?? "",
            gitUsername: formData.gitUsername,
            gitToken: formData.gitToken,
            gitConnectionId: formData.gitConnectionId,
        };
    }
    return { sourceType: "GIT_SSH", gitUrl: formData.gitUrl ?? "" };
}
