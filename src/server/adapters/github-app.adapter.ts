import { createSign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { requireSecret } from "@/server/config/platform-config";
import { ServiceException } from "@/shared/model/service.exception.model";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const REQUEST_TIMEOUT_MS = 10_000;

export type GitHubInstallation = {
    id: number;
    account: { id: number; login: string; type: string };
    repository_selection: string;
    permissions: Record<string, string>;
    suspended_at: string | null;
    html_url?: string;
};

type GitHubRepository = {
    id: number;
    name: string;
    full_name: string;
    private: boolean;
    default_branch: string;
    owner: { login: string };
};

type GitHubBranch = {
    name: string;
    commit: { sha: string };
};

type GitHubPullRequest = {
    state: "open" | "closed";
    head: { sha: string; ref: string };
};

type GitHubRepositoryFile = {
    content: string;
    blobSha: string;
    commitSha: string;
    path: string;
};

type GitHubAppConfiguration = {
    appId: string;
    appSlug: string;
    clientId: string;
    clientSecret: string;
    privateKey: string;
    webhookSecret: string;
};

type GitTree = { sha: string; tree: Array<{ path: string; type: string; sha: string }> };

/** Walks a folder's path down both trees; equal subtrees end the walk early. */
async function sameTree(read: (sha: string) => Promise<GitTree>, roots: GitTree[], folder: string) {
    let trees = roots;
    for (const name of folder.split("/").filter((segment) => segment !== ".")) {
        const [before, after] = trees.map(
            ({ tree }) => tree.find((entry) => entry.type === "tree" && entry.path === name)?.sha,
        );
        if (!before || !after) return false;
        if (before === after) return true;
        trees = await Promise.all([read(before), read(after)]);
    }
    return trees[0].sha === trees[1].sha;
}

/**
 * A leading `/`, an empty, `.` or `..` segment or a backslash is refused: fetch would resolve it to another API path.
 */
function encodePath(filePath: string) {
    const segments = filePath.replace(/^\.\//, "").split("/");
    if (filePath.includes("\\") || segments.some((segment) => ["", ".", ".."].includes(segment)))
        throw new ServiceException(`${filePath} is not a path inside the repository.`);
    return segments.map(encodeURIComponent).join("/");
}

type FileCommit = {
    base: string;
    from?: string;
    branch: string;
    path: string;
    content: string;
    message: string;
    blobSha?: string;
};

export class GitHubRequestError extends ServiceException {
    constructor(readonly status: number) {
        super(`GitHub request failed with status ${status}.`);
    }
}

class GitHubAppAdapter {
    isConfigured() {
        try {
            this.getConfiguration();
            return true;
        } catch {
            return false;
        }
    }

    getAppSlug() {
        return this.getConfiguration().appSlug;
    }

    getClientId() {
        return this.getConfiguration().clientId;
    }

    getWebhookSecret() {
        return this.getConfiguration().webhookSecret;
    }

    async getInstallation(installationId: string): Promise<GitHubInstallation> {
        return await this.appRequest<GitHubInstallation>(`/app/installations/${this.numericId(installationId)}`);
    }

    async createInstallationToken(installationId: string, repositoryId?: string): Promise<string> {
        const response = await this.appRequest<{ token: string }>(
            `/app/installations/${this.numericId(installationId)}/access_tokens`,
            {
                method: "POST",
                ...(repositoryId
                    ? {
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ repository_ids: [Number(this.numericId(repositoryId))] }),
                      }
                    : {}),
            },
        );
        return response.token;
    }

    async listRepositories(installationId: string): Promise<GitHubRepository[]> {
        const token = await this.createInstallationToken(installationId);
        const repositories: GitHubRepository[] = [];
        for (let page = 1; page <= 100; page += 1) {
            const response = await this.request<{ repositories: GitHubRepository[] }>(
                `/installation/repositories?per_page=100&page=${page}`,
                token,
            );
            repositories.push(...response.repositories);
            if (response.repositories.length < 100) break;
        }
        return repositories;
    }

    async listBranches(installationId: string, owner: string, repository: string): Promise<GitHubBranch[]> {
        const token = await this.createInstallationToken(installationId);
        const branches: GitHubBranch[] = [];
        for (let page = 1; page <= 100; page += 1) {
            const response = await this.request<GitHubBranch[]>(
                `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/branches?per_page=100&page=${page}`,
                token,
            );
            branches.push(...response);
            if (response.length < 100) break;
        }
        return branches;
    }

    /** Needs the Checks write permission on the GitHub App. */
    async createCheckRun(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        check: {
            headSha: string;
            name: string;
            conclusion: "success" | "neutral" | "failure";
            title: string;
            summary: string;
        },
    ) {
        const token = await this.createInstallationToken(installationId, repositoryId);
        await this.request(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/check-runs`, token, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: check.name,
                head_sha: check.headSha,
                status: "completed",
                conclusion: check.conclusion,
                output: { title: check.title, summary: check.summary.slice(0, 65_000) },
            }),
        });
    }

    /** Needs the Deployments write permission on the GitHub App. */
    async createDeployment(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        deployment: { ref: string; environment: string; transient: boolean; production: boolean },
    ) {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const created = await this.request<{ id: number }>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/deployments`,
            token,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    ref: deployment.ref,
                    environment: deployment.environment,
                    auto_merge: false,
                    required_contexts: [],
                    transient_environment: deployment.transient,
                    production_environment: deployment.production,
                }),
            },
        );
        return String(created.id);
    }

    /** GitHub takes at most 140 characters of description. */
    async createDeploymentStatus(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        deploymentId: string,
        status: {
            state: "in_progress" | "success" | "failure";
            description: string;
            environmentUrl?: string;
            logUrl?: string;
        },
    ) {
        const token = await this.createInstallationToken(installationId, repositoryId);
        await this.request(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/deployments/${this.numericId(deploymentId)}/statuses`,
            token,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    state: status.state,
                    description: status.description.slice(0, 140),
                    environment_url: status.environmentUrl,
                    log_url: status.logUrl,
                }),
            },
        );
    }

    async getPullRequest(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        pullRequest: number,
    ): Promise<GitHubPullRequest> {
        const token = await this.createInstallationToken(installationId, repositoryId);
        return await this.request<GitHubPullRequest>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pulls/${pullRequest}`,
            token,
        );
    }

    async getBranchHead(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        branch: string,
    ) {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const { commit } = await this.request<GitHubBranch>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/branches/${encodePath(branch)}`,
            token,
        );
        return commit.sha;
    }

    async readRepositoryFile(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        ref: string,
        filePath: string,
    ): Promise<GitHubRepositoryFile> {
        const encodedPath = encodePath(filePath);
        const token = await this.createInstallationToken(installationId, repositoryId);
        const [file, commit] = await Promise.all([
            this.request<{ type: string; content?: string; encoding?: string; sha: string; path: string }>(
                `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
                token,
            ),
            this.request<{ sha: string }>(
                `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/commits/${encodeURIComponent(ref)}`,
                token,
            ),
        ]);
        if (file.type !== "file" || file.encoding !== "base64" || !file.content) {
            throw new ServiceException("The selected Compose path is not a readable file.");
        }
        return {
            content: Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8"),
            blobSha: file.sha,
            commitSha: commit.sha,
            path: file.path,
        };
    }

    /** Needs the Contents write permission; without it GitHub answers 403. */
    async commitFile(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        commit: FileCommit,
    ) {
        const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
        // Checked before anything is written, so a path outside the repository leaves no branch behind.
        const contents = `${repo}/contents/${encodePath(commit.path)}`;
        const token = await this.createInstallationToken(installationId, repositoryId);
        const from =
            commit.from ??
            (await this.request<{ object: { sha: string } }>(`${repo}/git/ref/heads/${encodePath(commit.base)}`, token))
                .object.sha;
        const json = { "Content-Type": "application/json" };
        await this.request(`${repo}/git/refs`, token, {
            method: "POST",
            headers: json,
            body: JSON.stringify({ ref: `refs/heads/${commit.branch}`, sha: from }),
        });
        await this.request(contents, token, {
            method: "PUT",
            headers: json,
            body: JSON.stringify({
                message: commit.message,
                content: Buffer.from(commit.content).toString("base64"),
                branch: commit.branch,
                ...(commit.blobSha ? { sha: commit.blobSha } : {}),
            }),
        });
    }

    /** Needs the Pull requests write permission. */
    async writePullRequestComment(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        comment: { pullRequest: number; commentId: string | null; body: string; marker: string },
    ): Promise<string> {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const issues = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues`;
        const body = `${comment.body}\n\n<!-- ${comment.marker} -->`;
        const init = (method: string) => ({
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ body }),
        });
        // Without a saved ID, another process may have written it already: the API and the worker each
        // comment, so the hidden marker finds that comment instead of adding a second one.
        // ponytail: two writers that both list before either posts still both post; a lock per pull request if seen.
        const commentId = comment.commentId ?? (await this.findMarkedComment(token, issues, comment));
        if (commentId) {
            try {
                await this.request(`${issues}/comments/${this.numericId(commentId)}`, token, init("PATCH"));
                return commentId;
            } catch (error) {
                if (!(error instanceof GitHubRequestError) || error.status !== 404) throw error;
            }
        }
        const created = await this.request<{ id: number }>(
            `${issues}/${comment.pullRequest}/comments`,
            token,
            init("POST"),
        );
        return String(created.id);
    }

    private async findMarkedComment(
        token: string,
        issues: string,
        comment: { pullRequest: number; marker: string },
    ): Promise<string | null> {
        const comments = await this.request<{ id: number; body?: string }[]>(
            `${issues}/${comment.pullRequest}/comments?per_page=100`,
            token,
        );
        const found = comments.find(({ body }) => body?.includes(`<!-- ${comment.marker} -->`));
        return found ? String(found.id) : null;
    }

    /** Needs the Pull requests write permission. */
    async createPullRequest(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        pullRequest: { base: string; head: string; title: string; body: string },
    ): Promise<{ url: string; number: number }> {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const created = await this.request<{ html_url: string; number: number }>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pulls`,
            token,
            { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pullRequest) },
        );
        return { url: created.html_url, number: created.number };
    }

    async getCommitMessage(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        sha: string,
    ) {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const { commit } = await this.request<{ commit: { message: string } }>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/commits/${encodeURIComponent(sha)}`,
            token,
        );
        return commit.message;
    }

    async sameFolders(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        commits: [string, string],
        folders: string[],
    ): Promise<boolean> {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const read = (sha: string) =>
            this.request<GitTree>(
                `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/trees/${encodeURIComponent(sha)}`,
                token,
            );
        const roots = await Promise.all(commits.map(read));
        for (const folder of folders) if (!(await sameTree(read, roots, folder))) return false;
        return true;
    }

    async findComposeFiles(
        installationId: string,
        repositoryId: string,
        owner: string,
        repository: string,
        ref: string,
    ): Promise<string[]> {
        const token = await this.createInstallationToken(installationId, repositoryId);
        const tree = await this.request<{ tree: Array<{ path: string; type: string }> }>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
            token,
        );
        const accepted = new Set(["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]);
        return tree.tree
            .filter(({ path, type }) => type === "blob" && accepted.has(path.split("/").at(-1)?.toLowerCase() ?? ""))
            .map(({ path }) => path)
            .sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right));
    }

    async exchangeUserCode(code: string, redirectUri: string): Promise<string> {
        const config = this.getConfiguration();
        const response = await fetch("https://github.com/login/oauth/access_token", {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": "Fastploy-Control-Plane",
            },
            body: new URLSearchParams({
                client_id: config.clientId,
                client_secret: config.clientSecret,
                code,
                redirect_uri: redirectUri,
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const body = (await response.json()) as { access_token?: string; error?: string };
        if (!response.ok || !body.access_token) {
            throw new ServiceException(`GitHub authorization failed${body.error ? `: ${body.error}` : "."}`);
        }
        return body.access_token;
    }

    /**
     * Every installation of the GitHub App the person can reach, which takes only reading one of its repositories, so
     * `userOwnsAccount` decides which of them they may link.
     */
    async listUserInstallations(userToken: string): Promise<GitHubInstallation[]> {
        const installations: GitHubInstallation[] = [];
        for (let page = 1; page <= 100; page += 1) {
            const response = await this.request<{ installations: GitHubInstallation[] }>(
                `/user/installations?per_page=100&page=${page}`,
                userToken,
            );
            installations.push(...response.installations);
            if (response.installations.length < 100) break;
        }
        return installations;
    }

    /**
     * A person owns their own account. An organization's installation is theirs when they administer every repository
     * it grants: GitHub tells an App user token who administers a repository, but not who owns an organization unless
     * the App may read its members, which Fastploy's App does not ask for.
     */
    async userOwnsAccount(
        userToken: string,
        installation: Pick<GitHubInstallation, "id" | "account">,
    ): Promise<boolean> {
        const { account } = installation;
        if (account.type === "User") return (await this.request<{ id: number }>("/user", userToken)).id === account.id;
        if (account.type !== "Organization") return false;
        const granted = await this.listRepositories(String(installation.id));
        const theirs = await this.repositoriesOfUser(userToken, installation.id).catch((error: unknown) => {
            if (error instanceof GitHubRequestError && error.status < 500) return [];
            throw error;
        });
        const administered = new Set(theirs.filter(({ permissions }) => permissions?.admin).map(({ id }) => id));
        return granted.length > 0 && granted.every(({ id }) => administered.has(id));
    }

    private async repositoriesOfUser(userToken: string, installationId: number) {
        const repositories: Array<{ id: number; permissions?: { admin?: boolean } }> = [];
        for (let page = 1; page <= 100; page += 1) {
            const response = await this.request<{ repositories: typeof repositories }>(
                `/user/installations/${installationId}/repositories?per_page=100&page=${page}`,
                userToken,
            );
            repositories.push(...response.repositories);
            if (response.repositories.length < 100) break;
        }
        return repositories;
    }

    private async appRequest<T>(path: string, init?: RequestInit): Promise<T> {
        return await this.request<T>(path, this.createAppJwt(), init);
    }

    /**
     * GitHub now and then answers a 5xx the next attempt does not get. Reads and installation tokens are tried three
     * times; a check run or a deployment once, since a retry could post it twice.
     */
    private async request<T>(path: string, token: string, init?: RequestInit): Promise<T> {
        const attempts = !init?.method || path.endsWith("/access_tokens") ? 3 : 1;
        for (let attempt = 1; ; attempt += 1) {
            const response = await fetch(`${GITHUB_API_URL}${path}`, {
                ...init,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                headers: {
                    Accept: "application/vnd.github+json",
                    Authorization: `Bearer ${token}`,
                    "X-GitHub-Api-Version": GITHUB_API_VERSION,
                    "User-Agent": "Fastploy-Control-Plane",
                    ...init?.headers,
                },
            });
            if (response.ok) return (await response.json()) as T;
            if (response.status < 500 || attempt >= attempts) throw new GitHubRequestError(response.status);
            await delay(300 * attempt);
        }
    }

    private createAppJwt() {
        const config = this.getConfiguration();
        const now = Math.floor(Date.now() / 1000);
        const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
        const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: config.appId })).toString(
            "base64url",
        );
        const unsigned = `${header}.${payload}`;
        const signature = createSign("RSA-SHA256").update(unsigned).end().sign(config.privateKey, "base64url");
        return `${unsigned}.${signature}`;
    }

    private getConfiguration(): GitHubAppConfiguration {
        return {
            appId: this.requiredValue("GITHUB_APP_ID"),
            appSlug: this.requiredValue("GITHUB_APP_SLUG"),
            clientId: this.requiredValue("GITHUB_APP_CLIENT_ID"),
            clientSecret: this.requiredSecret("GITHUB_APP_CLIENT_SECRET"),
            privateKey: this.requiredSecret("GITHUB_APP_PRIVATE_KEY"),
            webhookSecret: this.requiredSecret("GITHUB_APP_WEBHOOK_SECRET"),
        };
    }

    private requiredSecret(name: string) {
        try {
            return requireSecret(name);
        } catch (error) {
            throw new ServiceException(error instanceof Error ? error.message : String(error));
        }
    }

    private requiredValue(name: string) {
        const value = process.env[name]?.trim();
        if (!value) throw new ServiceException(`${name} is not configured.`);
        return value;
    }

    private numericId(value: string) {
        if (!/^\d+$/.test(value)) throw new ServiceException("Invalid GitHub installation ID.");
        return value;
    }
}

const githubAppAdapter = new GitHubAppAdapter();
export default githubAppAdapter;
