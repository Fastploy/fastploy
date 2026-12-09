import gitConnectionService from "./git-connection.service";
import githubAppService from "./github-app.service";

export type GitSource = {
    sourceType: string;
    gitUrl?: string | null;
    gitUsername?: string | null;
    gitToken?: string | null;
    gitConnectionId?: string | null;
    githubAppInstallationId?: string | null;
    githubRepositoryId?: string | null;
    githubRepositoryOwner?: string | null;
    githubRepositoryName?: string | null;
};

/** GitHub installation tokens last an hour, so a build waiting in its Compute's queue asks again when it starts. */
export async function withGitSourceCredentials<T extends GitSource>(organizationId: string, source: T): Promise<T> {
    const app = { ...source };
    if (
        app.sourceType === "GITHUB" &&
        app.githubAppInstallationId &&
        app.githubRepositoryId &&
        app.githubRepositoryOwner &&
        app.githubRepositoryName
    ) {
        const credentials = await githubAppService.getRepositoryCredentials(organizationId, {
            githubAppInstallationId: app.githubAppInstallationId,
            githubRepositoryId: app.githubRepositoryId,
            githubRepositoryOwner: app.githubRepositoryOwner,
            githubRepositoryName: app.githubRepositoryName,
        });
        app.gitUrl = credentials.gitUrl;
        app.gitUsername = credentials.username;
        app.gitToken = credentials.token;
    }
    if (app.gitConnectionId) {
        const connection = await gitConnectionService.getCredentialsForRepository(
            organizationId,
            app.gitConnectionId,
            app.gitUrl ?? "",
        );
        app.gitUsername = connection.username;
        app.gitToken = connection.token;
    }
    return app;
}
