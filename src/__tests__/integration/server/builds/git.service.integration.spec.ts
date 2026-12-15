import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createGitApp, GitTestRepositories } from "@/__tests__/git-test-repositories.utils";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import { PathUtils } from "@/server/utils/path.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";

const appGitSshKeyServiceMock = vi.hoisted(() => ({
    writePrivateKeyToTempFile: vi.fn(),
    removeTempKeyFile: vi.fn(),
}));

vi.mock("@/server/apps/app-git-ssh-key.service", () => ({
    default: appGitSshKeyServiceMock,
}));

// The remote's host resolves to a public address, as a customer's does; Git itself reads the local repository.
vi.mock("@/server/utils/outbound-hostname.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/utils/outbound-hostname.utils")>()),
    resolvePublicAddresses: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

// A limit a test repository can pass.
vi.mock("@/server/builds/build-workspace.constants", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/builds/build-workspace.constants")>()),
    GIT_CLONE_LIMIT_MIB: 2,
}));

import gitService from "@/server/builds/git.service";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();
const COMMIT_MESSAGE = "Add a Dockerfile";
let root: string;
let git: (...args: string[]) => void;

type Commit = { files?: Record<string, string | Buffer>; links?: Record<string, string> };

/**
 * A bare repository with `main` and `feature`, and a home whose Git configuration serves it at both test addresses.
 * Git runs with only the home the control plane gives it, so the configuration reaches every clone and listing.
 */
async function createLocalRemote() {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-git-remote-"));
    const remote = path.join(root, "example-node-app.git");
    const work = path.join(root, "work");
    const home = path.join(root, "home");
    await fs.mkdir(home);
    await fs.writeFile(
        path.join(home, ".gitconfig"),
        [
            "[user]",
            "\tname = Fastploy",
            "\temail = tests@fastploy.invalid",
            `[url "file://${remote}"]`,
            `\tinsteadOf = ${GitTestRepositories.publicHttpsUrl}`,
            `\tinsteadOf = ${GitTestRepositories.privateSshUrl}`,
            "",
        ].join("\n"),
    );
    git = (...args) =>
        execFileSync("git", args, { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "--quiet", "--bare", `--initial-branch=${GitTestRepositories.branch}`, remote);
    git("init", "--quiet", `--initial-branch=${GitTestRepositories.branch}`, work);
    await fs.writeFile(path.join(work, "Dockerfile"), "FROM node:24-alpine\n");
    git("-C", work, "add", "Dockerfile");
    git("-C", work, "commit", "--quiet", "-m", COMMIT_MESSAGE);
    git("-C", work, "push", "--quiet", remote, GitTestRepositories.branch, `${GitTestRepositories.branch}:feature`);
    vi.stubEnv("HOME", home);
}

/** Puts a commit with only these files and links on a branch of its own. */
async function pushBranch(branch: string, { files = {}, links = {} }: Commit) {
    const work = await fs.mkdtemp(path.join(root, "branch-"));
    git("init", "--quiet", `--initial-branch=${branch}`, work);
    const paths = [...Object.keys(files), ...Object.keys(links)];
    await Promise.all(paths.map((file) => fs.mkdir(path.join(work, path.dirname(file)), { recursive: true })));
    for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(work, file), content);
    for (const [link, target] of Object.entries(links)) await fs.symlink(target, path.join(work, link));
    git("-C", work, "add", "--force", "--all");
    git("-C", work, "commit", "--quiet", "--allow-empty", "-m", COMMIT_MESSAGE);
    git("-C", work, "push", "--quiet", "--force", path.join(root, "example-node-app.git"), branch);
}

const appOn = (gitBranch: string, dockerfilePath: string) => ({
    ...createGitApp({ id: `git-${gitBranch}`, sourceType: "GIT", gitUrl: GitTestRepositories.publicHttpsUrl }),
    gitBranch,
    dockerfilePath,
});

const checkDockerfile = (branch: string, dockerfilePath: string) =>
    gitService.openGitContext(appOn(branch, dockerfilePath), (ctx) => ctx.checkIfDockerfileExists());

async function expectRepositoryCloneWorks(app: AppExecutionModel) {
    await gitService.openGitContext(app, async (ctx) => {
        await expect(ctx.latestCommit()).resolves.toEqual({
            hash: expect.stringMatching(/^[0-9a-f]{40}$/),
            message: COMMIT_MESSAGE,
        });
    });
}

describe("git.service integration", () => {
    beforeAll(createLocalRemote);

    beforeEach(() => {
        vi.clearAllMocks();
        appGitSshKeyServiceMock.writePrivateKeyToTempFile.mockImplementation(async (appId: string) =>
            path.join(root, `${appId}.key`),
        );
        appGitSshKeyServiceMock.removeTempKeyFile.mockResolvedValue(undefined);
    });

    afterAll(async () => {
        if (originalInternalDataRoot) {
            Object.defineProperty(PathUtils, "internalDataRoot", originalInternalDataRoot);
        }
        if (originalTempDataRoot) {
            Object.defineProperty(PathUtils, "tempDataRoot", originalTempDataRoot);
        }
        vi.unstubAllEnvs();
        await fs.rm(root, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    it("clones a repository over HTTPS", async () => {
        await expectRepositoryCloneWorks(
            createGitApp({
                id: "git-public-https",
                sourceType: "GIT",
                gitUrl: GitTestRepositories.publicHttpsUrl,
            }),
        );

        expect(appGitSshKeyServiceMock.writePrivateKeyToTempFile).not.toHaveBeenCalled();
    });

    it("lists a repository's branches over HTTPS, its default branch first", async () => {
        const branches = await gitService.listRemoteBranches({
            id: "git-public-https-branches",
            sourceType: "GIT",
            gitUrl: GitTestRepositories.publicHttpsUrl,
        });

        expect(branches).toEqual([GitTestRepositories.branch, "feature"]);
        expect(appGitSshKeyServiceMock.writePrivateKeyToTempFile).not.toHaveBeenCalled();
    });

    it("clones a repository over SSH with the App's key, and removes the key afterwards", async () => {
        await expectRepositoryCloneWorks(
            createGitApp({
                id: "git-private-ssh",
                sourceType: "GIT_SSH",
                gitUrl: GitTestRepositories.privateSshUrl,
            }),
        );

        expect(appGitSshKeyServiceMock.writePrivateKeyToTempFile).toHaveBeenCalledWith("git-private-ssh");
        expect(appGitSshKeyServiceMock.removeTempKeyFile).toHaveBeenCalledWith(path.join(root, "git-private-ssh.key"));
    });

    it("lists a repository's branches over SSH with the App's key, and removes the key afterwards", async () => {
        const branches = await gitService.listRemoteBranches({
            id: "git-private-ssh-branches",
            sourceType: "GIT_SSH",
            gitUrl: GitTestRepositories.privateSshUrl,
        });

        expect(branches).toEqual([GitTestRepositories.branch, "feature"]);
        expect(appGitSshKeyServiceMock.writePrivateKeyToTempFile).toHaveBeenCalledWith("git-private-ssh-branches");
        expect(appGitSshKeyServiceMock.removeTempKeyFile).toHaveBeenCalledWith(
            path.join(root, "git-private-ssh-branches.key"),
        );
    });

    it.each([
        ["at the root", ["Dockerfile", "api/Dockerfile"], "./Dockerfile"],
        [
            "at the shortest path",
            ["zeta/Dockerfile", "api/Dockerfile", "node_modules/a/Dockerfile"],
            "./api/Dockerfile",
        ],
        ["nowhere", ["src/index.ts"], undefined],
    ])("finds the branch's Dockerfile %s", async (_where, files, found) => {
        await pushBranch("detect", { files: Object.fromEntries(files.map((file) => [file, "FROM node:24-alpine\n"])) });

        const detected = gitService.detectDockerfilePath({
            id: "git-detect",
            sourceType: "GIT",
            gitUrl: GitTestRepositories.publicHttpsUrl,
            gitBranch: "detect",
        });

        await expect(detected).resolves.toBe(found);
    });

    it.each([
        [
            ["api/Dockerfile", "hello/Dockerfile"],
            "There is no Dockerfile at web/Dockerfile on qa. The path starts at the repository's root; the branch has api/Dockerfile, hello/Dockerfile.",
        ],
        [["web/index.ts"], "There is no Dockerfile on qa. Add one, or switch the build to Automatic."],
    ])("fails a missing Dockerfile for good and names the branch's Dockerfiles (%j)", async (files, message) => {
        await pushBranch("qa", { files: Object.fromEntries(files.map((file) => [file, "FROM node:24-alpine\n"])) });

        const check = checkDockerfile("qa", "web/Dockerfile");

        await expect(check).rejects.toThrow(message);
        await expect(check).rejects.toBeInstanceOf(DeploymentFailedException);
        await expect(check).rejects.toMatchObject({ stage: "BUILD" });
    });

    it("accepts a Dockerfile behind a link inside the repository and refuses one that leaves it", async () => {
        await pushBranch("links", {
            files: { "docker/web.Dockerfile": "FROM node:24-alpine\n" },
            links: { Dockerfile: "docker/web.Dockerfile", web: "docker", "api.Dockerfile": "../api/Dockerfile" },
        });

        await expect(checkDockerfile("links", "./Dockerfile")).resolves.toBeUndefined();
        await expect(checkDockerfile("links", "web/web.Dockerfile")).resolves.toBeUndefined();
        await expect(checkDockerfile("links", "api.Dockerfile")).rejects.toThrow(
            "api.Dockerfile is a link that leaves the repository. Commit the Dockerfile itself.",
        );
    });

    it("reads the .env files of the root and the App's folder, not .envrc, links or other folders", async () => {
        await pushBranch("env-files", {
            files: {
                ".env.example": "API_URL=https://api.example.test\n",
                ".envrc": "use node\n",
                "apps/web/.env": "PORT=3000\n",
                "apps/api/.env": "PORT=4000\n",
            },
            links: { ".env.local": "apps/web/.env" },
        });
        const app = appOn("env-files", "./Dockerfile");

        await expect(gitService.openGitContext(app, (ctx) => ctx.envFiles("apps/web"))).resolves.toEqual([
            { path: ".env.example", content: "API_URL=https://api.example.test\n" },
            { path: "apps/web/.env", content: "PORT=3000\n" },
        ]);
        await expect(gitService.openGitContext(app, (ctx) => ctx.envFiles(null))).resolves.toEqual([
            { path: ".env.example", content: "API_URL=https://api.example.test\n" },
        ]);
    });

    it("stops downloading a repository that passes the limit, says so, and leaves nothing behind", async () => {
        await pushBranch("large", { files: { "video.bin": randomBytes(5 * 1024 * 1024) } });
        const app = appOn("large", "./Dockerfile");

        await expect(gitService.openGitContext(app, (ctx) => ctx.latestCommit())).rejects.toThrow(
            "Git: the repository is larger than 2 MiB at its latest commit. Keep large files out of it.",
        );
        await expect(fs.access(PathUtils.gitRootPathForApp(app.id))).rejects.toThrow("ENOENT");
    });

    it("fails a clone of a branch the repository lacks for good, saying so", async () => {
        const clone = gitService.openGitContext(appOn("deleted-branch", "./Dockerfile"), (ctx) => ctx.latestCommit());

        await expect(clone).rejects.toThrow("Git: the repository has no such branch. Choose one of its branches.");
        await expect(clone).rejects.toMatchObject({ name: "DeploymentFailedException", stage: "BUILD" });
    });

    it("reads one App's repository in two calls at once, neither deleting the other's checkout", async () => {
        const app = appOn(GitTestRepositories.branch, "./Dockerfile");
        const { promise: inside, resolve: enter } = Promise.withResolvers<void>();
        const { promise: held, resolve: release } = Promise.withResolvers<void>();
        const deploy = gitService.openGitContext(app, async (ctx) => {
            enter();
            await held;
            return ctx.latestCommit();
        });
        await inside;

        const detected = gitService.detectDockerfilePath({
            id: app.id,
            sourceType: "GIT",
            gitUrl: GitTestRepositories.publicHttpsUrl,
            gitBranch: GitTestRepositories.branch,
        });

        await expect(detected).resolves.toBe("./Dockerfile");
        release();
        await expect(deploy).resolves.toMatchObject({ message: COMMIT_MESSAGE });
        await expect(fs.access(PathUtils.gitRootPathForApp(app.id))).rejects.toThrow("ENOENT");
    });
});
