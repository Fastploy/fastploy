import { execFile } from "node:child_process";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type { AppGitBranchesLookupModel } from "@/shared/model/app-source-info.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import { required } from "@/shared/utils/required.utils";
import appGitSshKeyService from "../apps/app-git-ssh-key.service";
import { authenticatedHttpsGitUrl } from "../utils/git-url.utils";
import { resolvePublicAddresses } from "../utils/outbound-hostname.utils";
import { PathUtils } from "../utils/path.utils";
import { shellQuote } from "../utils/shell-quote.utils";

type GitConnectionInfo = AppGitBranchesLookupModel & Pick<AppExecutionModel, "id">;
type GitDockerfileDetectionInfo = GitConnectionInfo & Pick<AppExecutionModel, "gitBranch">;

const execFileAsync = promisify(execFile);
const FRESH_TOKEN_ATTEMPTS = 3;
const FRESH_TOKEN_RETRY_MS = 3_000;
const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "build", "coverage"]);
/** A shallow clone of even a large repository ends well within this; a remote that stops answering ends here. */
const GIT_TIMEOUT_MS = 10 * 60_000;
/** An HTTPS transfer slower than 1 KB/s for a minute has stalled. */
const GIT_OPTIONS = ["-c", "http.followRedirects=false", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"];

/** What Git prints for a failure people can fix, and what to tell them; `ssh` for a Git-over-SSH source. */
const GIT_ERRORS: { says: string; fix: string; ssh?: string }[] = [
    {
        says: "Permission denied",
        fix: "Git: Permission denied. Please check your Git credentials or SSH key.",
        ssh: "Git: SSH permission denied. Please check your SSH key configuration and ensure the public key is added to your Git provider.",
    },
    { says: "Host key verification failed", fix: "Git: SSH host key verification failed." },
    { says: "Repository not found", fix: "Git repository not found. Please check the repository URL." },
    { says: "Authentication failed", fix: "Git authentication failed. Please check your credentials." },
];

async function runGit(args: string[], options: { cwd?: string; sshCommand?: string } = {}) {
    const { stdout } = await execFileAsync("git", [...GIT_OPTIONS, ...args], {
        cwd: options.cwd,
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        // Git talks to customer remotes, so it gets no more of the environment than it needs: the control plane's
        // holds its secrets, such as FP_ENCRYPTION_KEY.
        env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            NODE_ENV: process.env.NODE_ENV,
            GIT_TERMINAL_PROMPT: "0",
            ...(options.sshCommand ? { GIT_SSH_COMMAND: options.sshCommand } : {}),
        },
        maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
}

/**
 * Every address the host resolves to must be public, and HTTPS connections are pinned to the checked addresses so a
 * later DNS answer cannot redirect them. SSH completes only with host keys the operator trusts.
 */
async function publicRemoteConfig(gitUrl: string): Promise<string[]> {
    // scp-like remotes (git@host:owner/repo.git) are SSH.
    const url = new URL(gitUrl.includes("://") ? gitUrl : `ssh://${gitUrl.replace(":", "/")}`);
    if (url.protocol !== "https:" && url.protocol !== "ssh:") {
        throw new ServiceException("Git repositories must use HTTPS or SSH.");
    }
    const addresses = await resolvePublicAddresses(url.hostname);
    if (url.protocol === "ssh:" || isIP(url.hostname.replace(/^\[|\]$/g, ""))) return [];
    const pinned = addresses.map(({ address, family }) => (family === 6 ? `[${address}]` : address));
    return ["-c", `http.curloptResolve=${url.hostname}:${url.port || 443}:${pinned.join(",")}`];
}

const fileExists = (pathName: string) =>
    fs.promises.access(pathName).then(
        () => true,
        () => false,
    );

class GitService {
    async openGitContext<T>(app: AppExecutionModel, action: (ctx: InternalGitService) => Promise<T>): Promise<T> {
        const remoteConfig = await publicRemoteConfig(this.getGitUrl(app));
        try {
            let internalGitService: InternalGitService | undefined;
            try {
                await this.cloneWithFreshToken(app, remoteConfig);
                internalGitService = new InternalGitService(app);
            } catch (error) {
                const safeError = this.redactGitError(error, app.gitToken);
                console.error("Error while connecting to the git repository:", safeError);
                throw this.mapGitConnectionError(safeError, app.sourceType);
            }
            return await action(internalGitService);
        } finally {
            await this.cleanupLocalGitDataForApp(app);
        }
    }

    async listRemoteBranches(input: GitConnectionInfo): Promise<string[]> {
        const gitUrl = this.getGitUrl(input);
        const remoteConfig = await publicRemoteConfig(gitUrl);
        try {
            const sshKeyPath =
                input.sourceType === "GIT_SSH"
                    ? await appGitSshKeyService.writePrivateKeyToTempFile(input.id)
                    : undefined;
            const remoteBranches = await runGit(
                [...remoteConfig, "ls-remote", "--symref", "--", gitUrl, "HEAD", "refs/heads/*"],
                { sshCommand: this.getGitSshCommand(input.sourceType, sshKeyPath) },
            );
            return this.parseRemoteBranches(remoteBranches);
        } catch (error) {
            const safeError = this.redactGitError(error, "gitToken" in input ? input.gitToken : undefined);
            console.error("Error while listing git branches:", safeError);
            throw this.mapGitConnectionError(safeError, input.sourceType);
        } finally {
            if (input.sourceType === "GIT_SSH") {
                await appGitSshKeyService.cleanupTempKeyFile(input.id);
            }
        }
    }

    async detectDockerfilePath(input: GitDockerfileDetectionInfo): Promise<string | undefined> {
        return await this.openGitContext(input as AppExecutionModel, async (ctx) => ctx.detectDockerfilePath());
    }

    /**
     * GitHub's Git servers can answer "Repository not found" to a GitHub App token minted a moment ago, and
     * accept it seconds later, so a clone with one is tried again before it fails.
     */
    private async cloneWithFreshToken(app: AppExecutionModel, remoteConfig: string[]) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.pullLatestChangesFromRepo(app, remoteConfig);
            } catch (error) {
                const retry =
                    app.gitUsername === "x-access-token" &&
                    attempt < FRESH_TOKEN_ATTEMPTS &&
                    String(error).includes("Repository not found");
                if (!retry) throw error;
                await delay(FRESH_TOKEN_RETRY_MS);
            }
        }
    }

    private async cleanupLocalGitDataForApp(app: AppExecutionModel) {
        const gitPath = PathUtils.gitRootPathForApp(app.id);
        await fs.promises.rm(gitPath, { recursive: true, force: true });
        await appGitSshKeyService.cleanupTempKeyFile(app.id);
    }

    private async pullLatestChangesFromRepo(app: AppExecutionModel, remoteConfig: string[]) {
        console.log(`Pulling latest source for app ${app.id}...`);
        const gitPath = PathUtils.gitRootPathForApp(app.id);

        await fs.promises.rm(gitPath, { recursive: true, force: true });
        await fs.promises.mkdir(gitPath, { recursive: true });

        const sshKeyPath =
            app.sourceType === "GIT_SSH" ? await appGitSshKeyService.writePrivateKeyToTempFile(app.id) : undefined;
        const sshCommand = this.getGitSshCommand(app.sourceType, sshKeyPath);

        // Only the branch's latest commit is read, so its history is never downloaded.
        await runGit(
            [
                ...remoteConfig,
                "clone",
                "--depth=1",
                "--single-branch",
                "--no-tags",
                `--branch=${app.gitBranch ?? "main"}`,
                "--",
                this.getGitUrl(app),
                gitPath,
            ],
            { sshCommand },
        );
        console.log(`Source for app ${app.id} has been cloned successfully.`);
    }

    private getGitUrl(app: {
        sourceType: string;
        gitUrl?: string | null;
        gitUsername?: string | null;
        gitToken?: string | null;
    }) {
        const gitUrl = required(app.gitUrl);
        if (app.sourceType !== "GIT_SSH" && app.gitUsername && app.gitToken) {
            return authenticatedHttpsGitUrl(gitUrl, app.gitUsername, app.gitToken);
        }
        return gitUrl;
    }

    /**
     * No prompts, and gives up on a host that never answers or goes quiet instead of waiting for TCP until the
     * 10-minute limit. With a key, uses only that key and the host keys stored beside it.
     */
    private getGitSshCommand(sourceType: string, sshConfigPath?: string) {
        if (sourceType !== "GIT_SSH") return undefined;
        const waits = "-o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4";
        if (!sshConfigPath) return `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes ${waits}`;
        const hostsPath = path.join(path.dirname(sshConfigPath), "known_hosts");
        const hostsOption = `UserKnownHostsFile="${hostsPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
        return `ssh -i ${shellQuote(sshConfigPath)} -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o ${shellQuote(hostsOption)} ${waits}`;
    }

    private mapGitConnectionError(error: unknown, sourceType: AppExecutionModel["sourceType"]) {
        if (error instanceof Error && "killed" in error && error.killed) {
            return new ServiceException("Git: the repository did not answer within 10 minutes. Try again.");
        }
        const message = error instanceof Error ? error.message : "";
        const known = GIT_ERRORS.find(({ says }) => message.includes(says));
        if (known) return new ServiceException(sourceType === "GIT_SSH" ? (known.ssh ?? known.fix) : known.fix);
        return new ServiceException(`Error while connecting to the git repository: ${message || String(error)}`);
    }

    private redactGitError(error: unknown, token?: string | null) {
        if (!(error instanceof Error) || !token) return error;
        const encodedToken = encodeURIComponent(token);
        const message = error.message.replaceAll(token, "[REDACTED]").replaceAll(encodedToken, "[REDACTED]");
        // `killed` says the timeout ended git.
        return Object.assign(new Error(message), { name: error.name, killed: "killed" in error && error.killed });
    }

    private parseRemoteBranches(remoteBranches: string) {
        let defaultBranch: string | undefined;
        const branches = new Set<string>();

        remoteBranches
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .forEach((line) => {
                const [left, right] = line.split(/\s+/);
                if (left === "ref:" && right?.startsWith("refs/heads/") && line.endsWith("HEAD")) {
                    defaultBranch = this.stripHeadRef(right);
                    return;
                }
                if (right?.startsWith("refs/heads/")) {
                    branches.add(this.stripHeadRef(right));
                }
            });

        return this.sortBranches(Array.from(branches), defaultBranch);
    }

    private stripHeadRef(ref: string) {
        return ref.replace(/^refs\/heads\//, "");
    }

    private sortBranches(branches: string[], defaultBranch?: string) {
        const available = new Set(branches);
        const prioritySet = new Set(
            [defaultBranch, "main", "master"].filter((branch): branch is string => !!branch && available.has(branch)),
        );
        const prioritized = [...prioritySet];
        const rest = branches.filter((branch) => !prioritySet.has(branch)).sort((a, b) => a.localeCompare(b));

        return [...prioritized, ...rest];
    }
}

export class InternalGitService {
    constructor(private readonly app: AppExecutionModel) {}

    /** A missing Dockerfile fails the deployment for good: retrying the same commit finds the same files. */
    async checkIfDockerfileExists() {
        const gitPath = PathUtils.gitRootPathForApp(this.app.id);
        const dockerFilePath = this.app.dockerfilePath;
        if (!dockerFilePath) {
            throw new DeploymentFailedException("Dockerfile path is not set.", "BUILD");
        }
        if (await fileExists(path.join(gitPath, dockerFilePath))) return;
        const found = await this.sortedDockerfiles(gitPath);
        const branch = this.app.gitBranch ?? "main";
        throw new DeploymentFailedException(
            found.length
                ? `There is no Dockerfile at ${dockerFilePath} on ${branch}. The path starts at the repository's root; the branch has ${found.join(", ")}.`
                : `There is no Dockerfile on ${branch}. Add one, or switch the build to Automatic.`,
            "BUILD",
        );
    }

    async detectDockerfilePath() {
        const [preferred] = await this.sortedDockerfiles(PathUtils.gitRootPathForApp(this.app.id));
        return preferred && `./${preferred}`;
    }

    private async sortedDockerfiles(gitPath: string) {
        const dockerfiles = await this.findDockerfiles(gitPath);
        return dockerfiles.sort((a, b) => a.length - b.length || a.localeCompare(b));
    }

    private async findDockerfiles(rootPath: string): Promise<string[]> {
        const dockerfiles: string[] = [];
        const matches = fs.promises.glob("**/Dockerfile", {
            cwd: rootPath,
            withFileTypes: true,
            exclude: (entry) => entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name),
        });
        for await (const entry of matches) {
            if (entry.isFile()) dockerfiles.push(path.relative(rootPath, path.join(entry.parentPath, entry.name)));
        }
        return dockerfiles;
    }

    async latestCommit() {
        const [hash, message = ""] = (
            await runGit(["log", "-1", "--format=%H%x00%s"], { cwd: PathUtils.gitRootPathForApp(this.app.id) })
        )
            .trim()
            .split("\0");
        if (!hash) {
            throw new ServiceException("The git repository is empty.");
        }
        return { hash, message };
    }
}

const gitService = new GitService();
export default gitService;
