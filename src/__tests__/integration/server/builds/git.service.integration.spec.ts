import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createGitApp, GitTestRepositories } from "@/__tests__/git-test-repositories.utils";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import { PathUtils } from "@/server/utils/path.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";

const appGitSshKeyServiceMock = vi.hoisted(() => ({
    writePrivateKeyToTempFile: vi.fn(),
    cleanupTempKeyFile: vi.fn(),
}));

vi.mock("@/server/apps/app-git-ssh-key.service", () => ({
    default: appGitSshKeyServiceMock,
}));

// The remote's host resolves to a public address, as a customer's does; Git itself reads the local repository.
vi.mock("@/server/utils/outbound-hostname.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/utils/outbound-hostname.utils")>()),
    resolvePublicAddresses: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

import gitService from "@/server/builds/git.service";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();
const COMMIT_MESSAGE = "Add a Dockerfile";
let root: string;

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
    const git = (...args: string[]) =>
        execFileSync("git", args, { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "--quiet", "--bare", `--initial-branch=${GitTestRepositories.branch}`, remote);
    git("init", "--quiet", `--initial-branch=${GitTestRepositories.branch}`, work);
    await fs.writeFile(path.join(work, "Dockerfile"), "FROM node:24-alpine\n");
    git("-C", work, "add", "Dockerfile");
    git("-C", work, "commit", "--quiet", "-m", COMMIT_MESSAGE);
    git("-C", work, "push", "--quiet", remote, GitTestRepositories.branch, `${GitTestRepositories.branch}:feature`);
    vi.stubEnv("HOME", home);
}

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
        appGitSshKeyServiceMock.cleanupTempKeyFile.mockResolvedValue(undefined);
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
        expect(appGitSshKeyServiceMock.cleanupTempKeyFile).toHaveBeenCalledWith("git-private-ssh");
    });

    it("lists a repository's branches over SSH with the App's key, and removes the key afterwards", async () => {
        const branches = await gitService.listRemoteBranches({
            id: "git-private-ssh-branches",
            sourceType: "GIT_SSH",
            gitUrl: GitTestRepositories.privateSshUrl,
        });

        expect(branches).toEqual([GitTestRepositories.branch, "feature"]);
        expect(appGitSshKeyServiceMock.writePrivateKeyToTempFile).toHaveBeenCalledWith("git-private-ssh-branches");
        expect(appGitSshKeyServiceMock.cleanupTempKeyFile).toHaveBeenCalledWith("git-private-ssh-branches");
    });
});
