import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";

export type SourceType = "GITHUB" | "GIT" | "GIT_SSH" | "CONTAINER";
export type StepId =
    | "source"
    | "github-repository"
    | "git-url"
    | "ssh-url"
    | "branch"
    | "build"
    | "container-image"
    | "variables"
    | "summary";
export type SourceFormPatch = Partial<AppSourceInfoInputModel>;

export const sourceTypeLabels: Record<SourceType, string> = {
    GITHUB: "GitHub",
    GIT: "Git HTTPS",
    GIT_SSH: "Git SSH",
    CONTAINER: "Container image",
};

export const defaultDockerfilePath = "./Dockerfile";
