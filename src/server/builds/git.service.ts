import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type { AppGitBranchesLookupModel } from "@/shared/model/app-source-info.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import { required } from "@/shared/utils/required.utils";
import appGitSshKeyService from "../apps/app-git-ssh-key.service";
import { authenticatedHttpsGitUrl } from "../utils/git-url.utils";
import { resolvePublicAddresses } from "../utils/outbound-hostname.utils";
import { PathUtils } from "../utils/path.utils";
import { shellQuote } from "../utils/shell-quote.utils";
import { GIT_CLONE_LIMIT_MIB } from "./build-workspace.constants";

type GitConnectionInfo = AppGitBranchesLookupModel & Pick<AppExecutionModel, "id">;
type GitDockerfileDetectionInfo = GitConnectionInfo & Pick<AppExecutionModel, "gitBranch">;

const FRESH_TOKEN_ATTEMPTS = 3;
const FRESH_TOKEN_RETRY_MS = 3_000;
/** `.env`, `.env.example`, `.env.production` and the like; not `.envrc`, which direnv runs as a script. */
const ENV_FILE = /^\.env(\..+)?$/;
/** A variables file is a few kilobytes; anything larger is not one to import. */
const ENV_FILE_MAX_BYTES = 64 * 1024;
const ENV_FILE_LIMIT = 20;

const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "build", "coverage"]);
/** A shallow clone of even a large repository ends well within this; a remote that stops answering ends here. */
const GIT_TIMEOUT_MS = 10 * 60_000;
/** An HTTPS transfer slower than 1 KB/s for a minute has stalled. */
const GIT_OPTIONS = ["-c", "http.followRedirects=false", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"];

/**
 * Git with a limit on the size of any file it writes, in the 512-byte blocks of `ulimit` on Linux (macOS counts 1 KiB,
 * so it allows twice as much). A clone downloads into one pack file, so this bounds the disk it takes whatever the
 * remote sends. With the limit's signal ignored, Git reports the failed write instead of ending without a word.
 */
const LIMITED_GIT = `trap "" XFSZ && ulimit -f ${GIT_CLONE_LIMIT_MIB * 2048} && exec git "$@"`;
const REPOSITORY_TOO_LARGE = `Git: the repository is larger than ${GIT_CLONE_LIMIT_MIB} MiB at its latest commit. Keep large files out of it.`;

/**
 * What Git prints for a failure people can fix, and what to tell them; `ssh` for a Git-over-SSH source. A `permanent`
 * one fails a deployment at once: the same credentials, repository and branch answer the same when tried again.
 */
const GIT_ERRORS: { says: string; fix: string; ssh?: string; permanent?: true }[] = [
    {
        says: "Permission denied",
        fix: "Git: Permission denied. Please check your Git credentials or SSH key.",
        ssh: "Git: SSH permission denied. Please check your SSH key configuration and ensure the public key is added to your Git provider.",
        permanent: true,
    },
    { says: "Host key verification failed", fix: "Git: SSH host key verification failed." },
    {
        says: "Repository not found",
        fix: "Git repository not found. Please check the repository URL.",
        permanent: true,
    },
    {
        says: "Authentication failed",
        fix: "Git authentication failed. Please check your credentials.",
        permanent: true,
    },
    {
        says: "could not read Username",
        fix: "Git: this repository needs credentials. Choose a Git Connection, or enter a username and token.",
        permanent: true,
    },
    {
        says: "not found in upstream origin",
        fix: "Git: the repository has no such branch. Choose one of its branches.",
        permanent: true,
    },
    { says: "Could not resolve host", fix: "Git: the host was not found. Please check the repository URL." },
    { says: "File too large", fix: REPOSITORY_TOO_LARGE, permanent: true },
];

/** What Git printed, without the "Command failed:" line, which holds the internal command and the pinned address. */
function gitOutput(message: string) {
    const lines = message.split("\n");
    if (lines[0]?.startsWith("Command failed:")) lines.shift();
    return lines
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ");
}

function runGit(args: string[], options: { cwd?: string; sshCommand?: string; input?: string } = {}) {
    return new Promise<string>((resolve, reject) => {
        const git = execFile(
            "sh",
            ["-c", LIMITED_GIT, "git", ...GIT_OPTIONS, ...args],
            {
                cwd: options.cwd,
                timeout: GIT_TIMEOUT_MS,
                killSignal: "SIGKILL",
                // Git talks to customer remotes, so it gets no more of the environment than it needs: the control
                // plane's holds its secrets, such as FP_ENCRYPTION_KEY.
                env: {
                    PATH: process.env.PATH,
                    HOME: process.env.HOME,
                    NODE_ENV: process.env.NODE_ENV,
                    GIT_TERMINAL_PROMPT: "0",
                    // Reading a clone never downloads the files it left out.
                    GIT_NO_LAZY_FETCH: "1",
                    ...(options.sshCommand ? { GIT_SSH_COMMAND: options.sshCommand } : {}),
                },
                maxBuffer: 64 * 1024 * 1024,
            },
            (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        if (options.input !== undefined) git.stdin?.end(options.input);
    });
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

class GitService {
    /**
     * Each call clones into a checkout of its own under the App's folder: a deploy, a Dockerfile lookup and a source
     * save can read one App's repository at once, and one must never delete the checkout another still reads.
     */
    async openGitContext<T>(app: AppExecutionModel, action: (ctx: InternalGitService) => Promise<T>): Promise<T> {
        const remoteConfig = await publicRemoteConfig(this.getGitUrl(app));
        const checkout = path.join(PathUtils.gitRootPathForApp(app.id), randomUUID());
        try {
            let internalGitService: InternalGitService | undefined;
            try {
                await this.cloneWithFreshToken(app, remoteConfig, checkout);
                internalGitService = new InternalGitService(app, checkout);
            } catch (error) {
                const safeError = this.redactGitError(error, app.gitToken);
                console.error("Error while connecting to the git repository:", safeError);
                throw this.mapGitConnectionError(safeError, app.sourceType);
            }
            return await action(internalGitService);
        } finally {
            await fs.promises.rm(checkout, { recursive: true, force: true });
            // The App's folder goes with its last checkout; another call's checkout keeps it.
            await fs.promises.rmdir(path.dirname(checkout)).catch(() => undefined);
        }
    }

    async listRemoteBranches(input: GitConnectionInfo): Promise<string[]> {
        const gitUrl = this.getGitUrl(input);
        const remoteConfig = await publicRemoteConfig(gitUrl);
        try {
            const remoteBranches = await this.withSshCommand(input, (sshCommand) =>
                runGit([...remoteConfig, "ls-remote", "--symref", "--", gitUrl, "HEAD", "refs/heads/*"], {
                    sshCommand,
                }),
            );
            return this.parseRemoteBranches(remoteBranches);
        } catch (error) {
            const safeError = this.redactGitError(error, "gitToken" in input ? input.gitToken : undefined);
            console.error("Error while listing git branches:", safeError);
            throw this.mapGitConnectionError(safeError, input.sourceType);
        }
    }

    async detectDockerfilePath(input: GitDockerfileDetectionInfo): Promise<string | undefined> {
        return await this.openGitContext(input as AppExecutionModel, async (ctx) => ctx.detectDockerfilePath());
    }

    async readFile(input: GitDockerfileDetectionInfo, filePath: string): Promise<string | undefined> {
        return await this.openGitContext(input as AppExecutionModel, async (ctx) => ctx.readFile(filePath));
    }

    /** The `.env` files at the latest commit, in the repository's root and in `folder`, with their text. */
    async readEnvFiles(app: AppExecutionModel, folder: string | null) {
        return await this.openGitContext(app, async (ctx) => ctx.envFiles(folder));
    }

    /**
     * GitHub's Git servers can answer "Repository not found" to a GitHub App token minted a moment ago, and
     * accept it seconds later, so a clone with one is tried again before it fails.
     */
    private async cloneWithFreshToken(app: AppExecutionModel, remoteConfig: string[], checkout: string) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.pullLatestChangesFromRepo(app, remoteConfig, checkout);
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

    private async pullLatestChangesFromRepo(app: AppExecutionModel, remoteConfig: string[], gitPath: string) {
        console.log(`Pulling latest source for app ${app.id}...`);
        await fs.promises.rm(gitPath, { recursive: true, force: true });
        await fs.promises.mkdir(gitPath, { recursive: true });

        // Only the branch's latest commit and the paths in it are read: its history and its large files are never
        // downloaded, and no file is written, so no link in the repository is followed here.
        await this.withSshCommand(app, (sshCommand) =>
            runGit(
                [
                    ...remoteConfig,
                    "clone",
                    "--depth=1",
                    "--single-branch",
                    "--no-tags",
                    "--no-checkout",
                    "--filter=blob:limit=1m",
                    `--branch=${app.gitBranch ?? "main"}`,
                    "--",
                    this.getGitUrl(app),
                    gitPath,
                ],
                { sshCommand },
            ),
        );
        console.log(`Source for app ${app.id} has been cloned successfully.`);
    }

    /**
     * Runs Git with the App's deploy key for a Git SSH source, in a key file of this call's own that is removed
     * afterwards, also when Git fails.
     */
    private async withSshCommand<T>(
        source: { id: string; sourceType: string },
        run: (sshCommand: string | undefined) => Promise<T>,
    ): Promise<T> {
        if (source.sourceType !== "GIT_SSH") return run(undefined);
        const sshKeyPath = await appGitSshKeyService.writePrivateKeyToTempFile(source.id);
        try {
            return await run(this.getGitSshCommand(source.sourceType, sshKeyPath));
        } finally {
            if (sshKeyPath) await appGitSshKeyService.removeTempKeyFile(sshKeyPath);
        }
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
        if (!known)
            return new ServiceException(
                `Error while connecting to the git repository: ${gitOutput(message) || String(error)}`,
            );
        const words = sourceType === "GIT_SSH" ? (known.ssh ?? known.fix) : known.fix;
        return known.permanent ? new DeploymentFailedException(words, "BUILD") : new ServiceException(words);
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
    constructor(
        private readonly app: AppExecutionModel,
        private readonly checkout: string,
    ) {}

    /** A missing Dockerfile fails the deployment for good: retrying the same commit finds the same files. */
    async checkIfDockerfileExists() {
        const dockerFilePath = this.app.dockerfilePath;
        if (!dockerFilePath) {
            throw new DeploymentFailedException("Dockerfile path is not set.", "BUILD");
        }
        const kind = await this.kindOf(dockerFilePath);
        if (kind === "blob") return;
        if (kind === "outside") {
            throw new DeploymentFailedException(
                `${dockerFilePath} is a link that leaves the repository. Commit the Dockerfile itself.`,
                "BUILD",
            );
        }
        const found = await this.sortedDockerfiles();
        const branch = this.app.gitBranch ?? "main";
        throw new DeploymentFailedException(
            found.length
                ? `There is no Dockerfile at ${dockerFilePath} on ${branch}. The path starts at the repository's root; the branch has ${found.join(", ")}.`
                : `There is no Dockerfile on ${branch}. Add one, or switch the build to Automatic.`,
            "BUILD",
        );
    }

    async detectDockerfilePath() {
        const [preferred] = await this.sortedDockerfiles();
        return preferred && `./${preferred}`;
    }

    /** The file at the latest commit; undefined when it is missing, or a link out of the repository. */
    async readFile(filePath: string) {
        if ((await this.kindOf(filePath)) !== "blob") return undefined;
        const normalized = path.posix.normalize(filePath).replace(/^\/+/, "");
        return this.git(["cat-file", "-p", `HEAD:${normalized}`]);
    }

    /** What the path is at the latest commit, following links as a checkout would; undefined when nothing is there. */
    private async kindOf(filePath: string) {
        const normalized = path.posix.normalize(filePath).replace(/^\/+/, "");
        const answer = await this.git(["cat-file", "--batch-check=%(objecttype)", "--follow-symlinks", "-Z"], {
            input: `HEAD:${normalized}\0`,
        });
        // Git answers `symlink <length>` and then the target for a link that leaves the repository.
        if (answer.startsWith("symlink ")) return "outside";
        return answer === "blob\0" ? "blob" : undefined;
    }

    async envFiles(folder: string | null): Promise<{ path: string; content: string }[]> {
        const folders = new Set(["", folder ?? ""]);
        const paths = (await this.git(["ls-tree", "-r", "-z", "-l", "HEAD"]))
            .split("\0")
            .flatMap((entry) => {
                const [info = "", file = ""] = entry.split("\t");
                const [mode, , , size] = info.split(/\s+/);
                const name = file.split("/").pop() ?? "";
                const inFolder = folders.has(file.slice(0, -name.length - 1));
                return mode?.startsWith("100") && inFolder && ENV_FILE.test(name) && Number(size) <= ENV_FILE_MAX_BYTES
                    ? [file]
                    : [];
            })
            .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
            .slice(0, ENV_FILE_LIMIT);
        const contents = await Promise.all(paths.map((file) => this.readFile(file)));
        return paths.flatMap((file, index) => {
            const content = contents[index];
            return content === undefined ? [] : [{ path: file, content }];
        });
    }

    private async sortedDockerfiles() {
        const entries = (await this.git(["ls-tree", "-r", "-z", "HEAD"])).split("\0");
        return entries
            .filter((entry) => entry.startsWith("100"))
            .map((entry) => entry.slice(entry.indexOf("\t") + 1))
            .filter((file) => {
                const folders = file.split("/");
                return folders.pop() === "Dockerfile" && !folders.some((folder) => IGNORED_DIRECTORIES.has(folder));
            })
            .sort((a, b) => a.length - b.length || a.localeCompare(b));
    }

    private git(args: string[], options: { input?: string } = {}) {
        return runGit(args, { cwd: this.checkout, ...options });
    }

    async latestCommit() {
        const [hash, message = ""] = (await this.git(["log", "-1", "--format=%H%x00%s"])).trim().split("\0");
        if (!hash) {
            throw new ServiceException("The git repository is empty.");
        }
        return { hash, message };
    }
}

const gitService = new GitService();
export default gitService;
