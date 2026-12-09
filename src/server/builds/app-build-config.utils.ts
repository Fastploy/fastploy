import { createHmac } from "node:crypto";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { CryptoUtils } from "../utils/crypto.utils";
import type { EnvVariables } from "../utils/env-var.utils";

/**
 * A GitHub repository's ID survives renames; a Git URL drops scheme, user, `.git` and trailing slash, so
 * `git@host:acme/web.git` and `https://host/acme/web` are one.
 */
function repositoryIdentity(app: AppExecutionModel) {
    if (app.sourceType === "GITHUB" && app.githubRepositoryId) return `github:${app.githubRepositoryId}`;
    const gitUrl = app.gitUrl?.trim() ?? "";
    // scp-like remotes (git@host:owner/repo.git) are SSH.
    const url = URL.parse(gitUrl.includes("://") ? gitUrl : `ssh://${gitUrl.replace(":", "/")}`);
    const location = url ? `${url.host}${url.pathname}` : gitUrl;
    return location
        .toLowerCase()
        .replace(/\/+$/, "")
        .replace(/\.git$/, "");
}

/**
 * Keyed, so the hash reveals nothing about the values. Only build inputs count, so a variable only the running App
 * reads does not rebuild; it names no App, so another App's image from the same inputs, such as Staging's, is reused.
 */
export function appBuildConfigFingerprint(app: AppExecutionModel, buildVariables: EnvVariables): string {
    return createHmac("sha256", CryptoUtils.getKey())
        .update(
            JSON.stringify([
                repositoryIdentity(app),
                app.buildMethod,
                app.dockerfilePath,
                app.dockerBuildContext ?? null,
                app.dockerBuildTarget ?? null,
                app.dockerBuildArgs ?? null,
                app.rootDirectory ?? null,
                [...app.buildVariableNames].sort(),
                Object.entries(buildVariables).sort(([a], [b]) => (a < b ? -1 : 1)),
            ]),
        )
        .digest("hex");
}
