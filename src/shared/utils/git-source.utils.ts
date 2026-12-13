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

const GITHUB_REPOSITORY = /^(?:https:\/\/|git@|ssh:\/\/git@)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** The commit's page on GitHub, for a repository there; undefined for any other host. */
export function gitCommitUrl(
    source: {
        githubRepositoryOwner?: string | null;
        githubRepositoryName?: string | null;
        gitUrl?: string | null;
    },
    commit: string,
) {
    const [, owner, name] = source.gitUrl?.match(GITHUB_REPOSITORY) ?? [];
    const repository =
        source.githubRepositoryOwner && source.githubRepositoryName
            ? `${source.githubRepositoryOwner}/${source.githubRepositoryName}`
            : owner && name && `${owner}/${name}`;
    return repository ? `https://github.com/${repository}/commit/${commit}` : undefined;
}
