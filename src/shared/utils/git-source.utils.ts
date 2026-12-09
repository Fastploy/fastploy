/** GitHub, Git HTTPS and Git SSH Apps build from a repository; the rest run a container image. */
export const isGitSource = (sourceType: string) => ["GITHUB", "GIT", "GIT_SSH"].includes(sourceType);

/** Whether an App says where it comes from, so it can deploy: a repository and branch, or an image. */
export function isConfiguredSource(app: {
    sourceType: string;
    gitUrl?: string | null;
    gitBranch?: string | null;
    containerImageSource?: string | null;
}) {
    if (isGitSource(app.sourceType)) return !!app.gitUrl?.trim() && !!app.gitBranch?.trim();
    return app.sourceType === "CONTAINER" && !!app.containerImageSource?.trim();
}
