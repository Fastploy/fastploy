import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import githubAppAdapter, { type GitHubInstallation, GitHubRequestError } from "@/server/adapters/github-app.adapter";
import type {
    GitHubConnectOutcome,
    GitHubInstallationViewModel,
    GitHubRepositoryViewModel,
} from "@/shared/model/github-app.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import githubInstallationService from "./github-installation.service";

export class GitHubConnectError extends ServiceException {
    constructor(
        readonly outcome: GitHubConnectOutcome,
        message: string,
    ) {
        super(message);
        this.name = GitHubConnectError.name;
    }
}

export type GitHubRepositorySelection = {
    githubAppInstallationId: string;
    githubRepositoryId: string;
    githubRepositoryOwner: string;
    githubRepositoryName: string;
};

type GitHubCallback = { state: string; code: string; userId: string; redirectUri: string };

type GitHubBranchSource = { sourceType: string; gitBranch: string | null } & {
    [Key in keyof GitHubRepositorySelection]: string | null;
};

class GitHubAppService {
    async getInstallations(organizationId: string): Promise<GitHubInstallationViewModel[]> {
        return dataAccess.client.gitHubAppInstallation.findMany({
            where: { organizationId },
            orderBy: { accountLogin: "asc" },
            select: {
                id: true,
                installationId: true,
                accountLogin: true,
                accountType: true,
                repositorySelection: true,
                suspendedAt: true,
                removedAt: true,
            },
        });
    }

    /**
     * GitHub's user authorization comes back for an account where the GitHub App is installed already; its install
     * page offers only Configure there, which never returns to Fastploy.
     */
    async createConnectUrl(organizationId: string, userId: string, redirectUri: string) {
        const state = await this.createState(organizationId, userId);
        const query = new URLSearchParams({
            client_id: githubAppAdapter.getClientId(),
            state,
            redirect_uri: redirectUri,
        });
        return `https://github.com/login/oauth/authorize?${query}`;
    }

    async completeInstallation(input: GitHubCallback & { installationId: string }) {
        const { state, userToken } = await this.authorize(input);
        const installation = await githubAppAdapter.getInstallation(input.installationId);
        if (!(await githubAppAdapter.userOwnsAccount(userToken, installation))) {
            throw new GitHubConnectError(
                "not-yours",
                "The GitHub installation is on an account the authorized GitHub user does not own.",
            );
        }
        const [saved] = await this.link(state, [installation]);
        return saved;
    }

    /**
     * Links the GitHub App's installations the person may link that no Organization has. With none, they install it
     * on the install page, under a state of its own, since this one is used.
     */
    async completeAuthorization(input: GitHubCallback): Promise<{ installUrl?: string }> {
        const { state, userToken } = await this.authorize(input);
        const linkable: GitHubInstallation[] = [];
        for (const installation of await githubAppAdapter.listUserInstallations(userToken)) {
            if (await this.mayLink(state.organizationId, userToken, installation)) linkable.push(installation);
        }
        if (linkable.length > 0) {
            await this.link(state, linkable);
            return {};
        }
        await this.consumeState(dataAccess.client, state.id);
        return { installUrl: await this.createInstallUrl(state.organizationId, input.userId) };
    }

    private async createInstallUrl(organizationId: string, userId: string) {
        const state = await this.createState(organizationId, userId);
        return `https://github.com/apps/${encodeURIComponent(githubAppAdapter.getAppSlug())}/installations/new?state=${encodeURIComponent(state)}`;
    }

    private async createState(organizationId: string, userId: string) {
        if (!githubAppAdapter.isConfigured())
            throw new ServiceException("GitHub App is not configured for this Fastploy instance.");
        const state = randomBytes(32).toString("base64url");
        await dataAccess.client.gitHubIntegrationState.create({
            data: {
                organizationId,
                userId,
                tokenDigest: this.digest(state),
                expiresAt: new Date(Date.now() + 15 * 60_000),
            },
        });
        return state;
    }

    private async authorize(input: GitHubCallback) {
        const state = await dataAccess.client.gitHubIntegrationState.findFirst({
            where: {
                tokenDigest: this.digest(input.state),
                userId: input.userId,
                consumedAt: null,
                expiresAt: { gt: new Date() },
                organization: { members: { some: { userId: input.userId } } },
            },
        });
        if (!state) throw new GitHubConnectError("expired", "GitHub connection request is invalid or expired.");
        return { state, userToken: await githubAppAdapter.exchangeUserCode(input.code, input.redirectUri) };
    }

    /** One this Organization has is linked already, unless GitHub reported it uninstalled. */
    private async mayLink(organizationId: string, userToken: string, installation: GitHubInstallation) {
        const existing = await dataAccess.client.gitHubAppInstallation.findUnique({
            where: { installationId: String(installation.id) },
            select: { organizationId: true, removedAt: true },
        });
        if (existing && (existing.organizationId !== organizationId || !existing.removedAt)) return false;
        return await githubAppAdapter.userOwnsAccount(userToken, installation);
    }

    /** The state is consumed only once GitHub authorized the person, together with linking all or none. */
    private async link(state: { id: string; organizationId: string }, installations: GitHubInstallation[]) {
        try {
            return await dataAccess.client.$transaction(async (tx) => {
                await this.consumeState(tx, state.id);
                const saved = [];
                for (const installation of installations)
                    saved.push(await this.linkInstallation(tx, state.organizationId, installation));
                return saved;
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: state.organizationId, kind: "connections" });
        }
    }

    private async consumeState(db: Prisma.TransactionClient, id: string) {
        const now = new Date();
        const consumed = await db.gitHubIntegrationState.updateMany({
            where: { id, consumedAt: null, expiresAt: { gt: now } },
            data: { consumedAt: now },
        });
        if (consumed.count !== 1)
            throw new GitHubConnectError("expired", "GitHub connection request was already used or expired.");
    }

    private async linkInstallation(
        tx: Prisma.TransactionClient,
        organizationId: string,
        installation: GitHubInstallation,
    ) {
        const installationId = String(installation.id);
        const existing = await tx.gitHubAppInstallation.findUnique({ where: { installationId } });
        if (existing && existing.organizationId !== organizationId) throw linkedElsewhere();
        const fields = {
            accountLogin: installation.account.login,
            accountType: installation.account.type,
            repositorySelection: installation.repository_selection,
            permissions: installation.permissions,
            removedAt: null,
            suspendedAt: installation.suspended_at ? new Date(installation.suspended_at) : null,
        };
        const saved = await tx.gitHubAppInstallation.upsert({
            where: { installationId },
            create: { organizationId, installationId, ...fields },
            update: fields,
        });
        if (saved.organizationId !== organizationId) throw linkedElsewhere();
        await this.adoptReplacedInstallations(tx, saved);
        return saved;
    }

    /**
     * Reinstalling the GitHub App on an account gives a new installation; the uninstalled one's Apps and Stacks move to
     * it, so they deploy again without being pointed at it one by one.
     */
    private async adoptReplacedInstallations(
        tx: Prisma.TransactionClient,
        installation: { id: string; organizationId: string; accountLogin: string },
    ) {
        const replaced = await tx.gitHubAppInstallation.findMany({
            where: {
                organizationId: installation.organizationId,
                accountLogin: installation.accountLogin,
                removedAt: { not: null },
                id: { not: installation.id },
            },
            select: { id: true },
        });
        if (replaced.length === 0) return;
        const ids = replaced.map(({ id }) => id);
        const moved = { githubAppInstallationId: installation.id };
        await tx.app.updateMany({ where: { githubAppInstallationId: { in: ids } }, data: moved });
        await tx.stack.updateMany({ where: { githubAppInstallationId: { in: ids } }, data: moved });
        await tx.gitHubAppInstallation.deleteMany({ where: { id: { in: ids } } });
    }

    async listRepositories(organizationId: string, installationRecordId: string): Promise<GitHubRepositoryViewModel[]> {
        const installation = await this.getActiveInstallation(organizationId, installationRecordId);
        const repositories = await githubAppAdapter
            .listRepositories(installation.installationId)
            .catch(async (error: unknown) => {
                if (!(error instanceof GitHubRequestError) || error.status !== 404) throw error;
                // GitHub no longer knows it: the app was uninstalled without Fastploy hearing of it.
                await githubInstallationService.markRemoved(installation.installationId);
                throw uninstalled(installation.accountLogin);
            });
        return repositories
            .map((repository) => ({
                id: String(repository.id),
                name: repository.name,
                fullName: repository.full_name,
                private: repository.private,
                defaultBranch: repository.default_branch,
                owner: repository.owner.login,
            }))
            .sort((left, right) => left.fullName.localeCompare(right.fullName));
    }

    /** As the CLI knows it from a git remote. Undefined when no active installation reaches it. */
    async findRepository(organizationId: string, owner: string, name: string) {
        const installations = await dataAccess.client.gitHubAppInstallation.findMany({
            where: { organizationId, suspendedAt: null, removedAt: null },
            select: { id: true },
        });
        for (const installation of installations) {
            // One uninstalled account must not hide a repository another one reaches.
            const repositories = await this.listRepositories(organizationId, installation.id).catch((error) => {
                if (error instanceof ServiceException) return [];
                throw error;
            });
            const repository = repositories.find(
                (candidate) =>
                    candidate.owner.toLowerCase() === owner.toLowerCase() &&
                    candidate.name.toLowerCase() === name.toLowerCase(),
            );
            if (repository)
                return {
                    githubAppInstallationId: installation.id,
                    githubRepositoryId: repository.id,
                    githubRepositoryOwner: repository.owner,
                    githubRepositoryName: repository.name,
                    defaultBranch: repository.defaultBranch,
                };
        }
        return undefined;
    }

    async listBranches(organizationId: string, selection: GitHubRepositorySelection): Promise<string[]> {
        const { installation, repository } = await this.assertRepositorySelection(organizationId, selection);
        const branches = await githubAppAdapter.listBranches(
            installation.installationId,
            selection.githubRepositoryOwner,
            selection.githubRepositoryName,
        );
        const names = branches.map(({ name }) => name);
        return this.sortBranches(names, repository.defaultBranch);
    }

    /** Cached for a minute, and until the repository's next push. Undefined when GitHub cannot say. */
    async getBranchHead(organizationId: string, app: GitHubBranchSource) {
        const { gitBranch: branch, githubRepositoryId, githubRepositoryOwner: owner, githubRepositoryName: name } = app;
        if (app.sourceType !== "GITHUB" || !app.githubAppInstallationId || !githubRepositoryId || !owner || !name)
            return undefined;
        if (!branch) return undefined;
        try {
            const { installationId } = await this.getActiveInstallation(organizationId, app.githubAppInstallationId);
            return await githubAppAdapter.getBranchHead(installationId, githubRepositoryId, owner, name, branch);
        } catch (error) {
            // The button falls back to its usual label, so one line is enough.
            console.warn(
                `[GitHubApp] Could not read the head of ${owner}/${name}@${branch}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
        }
    }

    async assertRepositorySelection(organizationId: string, selection: GitHubRepositorySelection) {
        const installation = await this.getActiveInstallation(organizationId, selection.githubAppInstallationId);
        const repository = (await this.listRepositories(organizationId, selection.githubAppInstallationId)).find(
            ({ id }) => id === selection.githubRepositoryId,
        );
        if (
            !repository ||
            repository.owner !== selection.githubRepositoryOwner ||
            repository.name !== selection.githubRepositoryName
        ) {
            throw new ServiceException(
                `The Fastploy GitHub App on ${installation.accountLogin} cannot reach ${selection.githubRepositoryOwner}/${selection.githubRepositoryName}. Add the repository to its access in GitHub.`,
            );
        }
        return { installation, repository };
    }

    async getRepositoryCredentials(organizationId: string, selection: GitHubRepositorySelection) {
        const { installation, repository } = await this.assertRepositorySelection(organizationId, selection);
        return {
            gitUrl: `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}.git`,
            username: "x-access-token",
            token: await githubAppAdapter.createInstallationToken(
                installation.installationId,
                selection.githubRepositoryId,
            ),
        };
    }

    async readRepositoryFile(
        organizationId: string,
        selection: GitHubRepositorySelection,
        branch: string,
        filePath: string,
    ) {
        const { installation } = await this.assertRepositorySelection(organizationId, selection);
        if (!branch.trim() || !filePath.trim()) throw new ServiceException("Git Branch and file path are required.");
        return githubAppAdapter.readRepositoryFile(
            installation.installationId,
            selection.githubRepositoryId,
            selection.githubRepositoryOwner,
            selection.githubRepositoryName,
            branch,
            filePath,
        );
    }

    async getPullRequest(organizationId: string, selection: GitHubRepositorySelection, pullRequest: number) {
        const { installation } = await this.assertRepositorySelection(organizationId, selection);
        return githubAppAdapter.getPullRequest(
            installation.installationId,
            selection.githubRepositoryId,
            selection.githubRepositoryOwner,
            selection.githubRepositoryName,
            pullRequest,
        );
    }

    async createCheckRun(
        organizationId: string,
        selection: GitHubRepositorySelection,
        check: Parameters<typeof githubAppAdapter.createCheckRun>[4],
    ) {
        const { installation } = await this.assertRepositorySelection(organizationId, selection);
        await githubAppAdapter.createCheckRun(
            installation.installationId,
            selection.githubRepositoryId,
            selection.githubRepositoryOwner,
            selection.githubRepositoryName,
            check,
        );
    }

    /**
     * False whenever GitHub cannot tell, so what builds from them builds again instead of running something outdated.
     */
    async sameFolders(
        organizationId: string,
        selection: GitHubRepositorySelection,
        commits: [string, string],
        folders: string[],
    ) {
        try {
            const { installation } = await this.assertRepositorySelection(organizationId, selection);
            return await githubAppAdapter.sameFolders(
                installation.installationId,
                selection.githubRepositoryId,
                selection.githubRepositoryOwner,
                selection.githubRepositoryName,
                commits,
                folders,
            );
        } catch (error) {
            console.warn(`[GitHubApp] Could not compare ${folders.join(", ")} at ${commits.join(" and ")}.`, error);
            return false;
        }
    }

    /** Empty when GitHub cannot say. */
    async commitMessage(organizationId: string, selection: GitHubRepositorySelection, sha: string) {
        try {
            const { installation } = await this.assertRepositorySelection(organizationId, selection);
            return await githubAppAdapter.getCommitMessage(
                installation.installationId,
                selection.githubRepositoryId,
                selection.githubRepositoryOwner,
                selection.githubRepositoryName,
                sha,
            );
        } catch (error) {
            console.warn(`[GitHubApp] Could not read the message of commit ${sha}.`, error);
            return "";
        }
    }

    async findComposeFiles(organizationId: string, selection: GitHubRepositorySelection, branch: string) {
        const { installation } = await this.assertRepositorySelection(organizationId, selection);
        if (!branch.trim()) throw new ServiceException("Git Branch is required.");
        return githubAppAdapter.findComposeFiles(
            installation.installationId,
            selection.githubRepositoryId,
            selection.githubRepositoryOwner,
            selection.githubRepositoryName,
            branch,
        );
    }

    async getByExternalInstallationId(installationId: string) {
        return await dataAccess.client.gitHubAppInstallation.findUnique({ where: { installationId } });
    }

    async updateInstallationStatus(
        installationId: string,
        suspendedAt: Date | null,
        permissions?: Record<string, string>,
    ) {
        const installation = await this.getByExternalInstallationId(installationId);
        if (!installation) return;
        try {
            await dataAccess.client.gitHubAppInstallation.updateMany({
                where: { id: installation.id, removedAt: null },
                data: { suspendedAt, permissions },
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: installation.organizationId, kind: "connections" });
        }
    }

    private async getActiveInstallation(organizationId: string, id: string) {
        const installation = await dataAccess.client.gitHubAppInstallation.findFirst({
            where: { id, organizationId },
        });
        if (!installation) throw new ServiceException("GitHub installation not found.");
        if (installation.removedAt) throw uninstalled(installation.accountLogin);
        if (installation.suspendedAt)
            throw new ServiceException(
                `GitHub suspended the Fastploy GitHub App on ${installation.accountLogin}. Unsuspend it in that account's GitHub settings.`,
            );
        return installation;
    }

    private digest(value: string) {
        return createHash("sha256").update(value).digest("hex");
    }

    private sortBranches(branches: string[], defaultBranch?: string) {
        const available = new Set(branches);
        const prioritySet = new Set(
            [defaultBranch, "main", "master"].filter((item): item is string => !!item && available.has(item)),
        );
        const ordered = [...prioritySet];
        return [...ordered, ...branches.filter((item) => !prioritySet.has(item)).sort((a, b) => a.localeCompare(b))];
    }
}

function linkedElsewhere() {
    return new GitHubConnectError(
        "other-organization",
        "This GitHub installation is already connected to another Organization.",
    );
}

/** Installing again on the account moves its Apps and Stacks over. */
function uninstalled(accountLogin: string) {
    return new ServiceException(
        `The Fastploy GitHub App was uninstalled from ${accountLogin}. Install it again under Settings, Integrations.`,
    );
}

const githubAppService = new GitHubAppService();
export default githubAppService;
