type GitOptions = { cwd?: string; env: NodeJS.ProcessEnv; timeout?: number };
const gitMock = vi.hoisted(() => vi.fn<(args: string[], options: GitOptions) => Promise<string>>());
const gitOptions = vi.hoisted(() => [] as string[][]);

vi.mock("node:child_process", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:child_process")>();
    const execFile = (
        _file: string,
        args: string[],
        options: GitOptions,
        callback: (error: unknown, result?: { stdout: string; stderr: string }) => void,
    ) => {
        gitOptions.push(args.slice(0, 6));
        // Like Node, a command past its timeout is killed and fails with `killed` set.
        const timer = setTimeout(
            () => callback(Object.assign(new Error("Command failed: git ls-remote"), { killed: true })),
            options.timeout,
        );
        gitMock(args.slice(6), options).then(
            (stdout) => {
                clearTimeout(timer);
                callback(null, { stdout, stderr: "" });
            },
            (error) => {
                clearTimeout(timer);
                callback(error);
            },
        );
    };
    return { ...original, default: { ...original, execFile }, execFile };
});

const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));

const gitCall = (command: string) => gitMock.mock.calls.find(([args]) => args.includes(command));
const sshCommand = (command: string) => gitCall(command)?.[1].env.GIT_SSH_COMMAND;
const mockClone = (write: (repoPath: string) => Promise<void>) =>
    gitMock.mockImplementation(async (args) => {
        if (args.includes("clone")) await write(args.at(-1) as string);
        return "";
    });
const githubPin = ["-c", "http.curloptResolve=github.com:443:140.82.112.3"];

vi.mock("@/server/apps/app-git-ssh-key.service", () => ({
    default: {
        writePrivateKeyToTempFile: vi.fn(),
        cleanupTempKeyFile: vi.fn(),
    },
}));

import fs from "node:fs";
import path from "node:path";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import appGitSshKeyService from "../apps/app-git-ssh-key.service";
import { PathUtils } from "../utils/path.utils";
import gitService from "./git.service";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();

describe("GitService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        gitMock.mockResolvedValue("");
        dnsLookup.mockResolvedValue([{ address: "140.82.112.3", family: 4 }]);
    });

    afterAll(() => {
        if (originalInternalDataRoot) {
            Object.defineProperty(PathUtils, "internalDataRoot", originalInternalDataRoot);
        }
        if (originalTempDataRoot) {
            Object.defineProperty(PathUtils, "tempDataRoot", originalTempDataRoot);
        }
        vi.restoreAllMocks();
    });

    it("keeps HTTPS token authentication for GIT apps", async () => {
        await gitService.openGitContext(
            {
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/example-node-app.git",
                gitUsername: "user",
                gitToken: "token",
                gitBranch: "main",
            } as AppExecutionModel,
            async () => undefined,
        );

        expect(gitCall("clone")?.[0]).toEqual([
            ...githubPin,
            "clone",
            "--depth=1",
            "--single-branch",
            "--no-tags",
            "--branch=main",
            "--",
            "https://user:token@github.com/fastploy/example-node-app.git",
            expect.any(String),
        ]);
        expect(sshCommand("clone")).toBeUndefined();
    });

    it("gives git none of the control plane's secrets", async () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "control-plane-secret");
        try {
            await gitService.openGitContext(
                {
                    id: "app-1",
                    sourceType: "GIT",
                    gitUrl: "https://github.com/fastploy/example-node-app.git",
                    gitBranch: "main",
                } as AppExecutionModel,
                async () => undefined,
            );
        } finally {
            vi.unstubAllEnvs();
        }
        expect(gitCall("clone")?.[1].env).toEqual({
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            NODE_ENV: process.env.NODE_ENV,
            GIT_TERMINAL_PROMPT: "0",
        });
    });

    it("sets GIT_SSH_COMMAND for GIT_SSH apps with generated key", async () => {
        vi.mocked(appGitSshKeyService.writePrivateKeyToTempFile).mockResolvedValue("/tmp/id_ed25519");

        await gitService.openGitContext(
            {
                id: "app-1",
                sourceType: "GIT_SSH",
                gitUrl: "git@github.com:fastploy/example-node-app.git",
                gitUsername: "user",
                gitToken: "token",
                gitBranch: "main",
            } as AppExecutionModel,
            async () => undefined,
        );

        expect(gitCall("clone")?.[0]).toContain("git@github.com:fastploy/example-node-app.git");
        expect(sshCommand("clone")).toBe(
            "ssh -i '/tmp/id_ed25519' -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o 'UserKnownHostsFile=\"/tmp/known_hosts\"' -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4",
        );
    });

    it("gives SSH without a key the same time limits and no prompts", async () => {
        vi.mocked(appGitSshKeyService.writePrivateKeyToTempFile).mockResolvedValue(undefined);

        await gitService.openGitContext(
            {
                id: "app-1",
                sourceType: "GIT_SSH",
                gitUrl: "git@github.com:fastploy/example-node-app.git",
                gitBranch: "main",
            } as AppExecutionModel,
            async () => undefined,
        );

        expect(gitCall("clone")?.[0]).toContain("git@github.com:fastploy/example-node-app.git");
        // A host that accepts the connection and then says nothing fails in a minute, not at the 10-minute limit.
        expect(sshCommand("clone")).toBe(
            "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4",
        );
    });

    it("lists remote branches with the default branch first and common branches prioritized", async () => {
        gitMock.mockResolvedValue(
            [
                "ref: refs/heads/develop\tHEAD",
                "1111111111111111111111111111111111111111\tHEAD",
                "2222222222222222222222222222222222222222\trefs/heads/z-feature",
                "3333333333333333333333333333333333333333\trefs/heads/main",
                "4444444444444444444444444444444444444444\trefs/heads/develop",
                "5555555555555555555555555555555555555555\trefs/heads/master",
                "6666666666666666666666666666666666666666\trefs/heads/a-feature",
            ].join("\n"),
        );

        await expect(
            gitService.listRemoteBranches({
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/example-node-app.git",
            }),
        ).resolves.toEqual(["develop", "main", "master", "a-feature", "z-feature"]);
    });

    it("uses typed HTTPS credentials only for the remote branch lookup", async () => {
        gitMock.mockResolvedValue("1111111111111111111111111111111111111111\trefs/heads/main");

        await gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT",
            gitUrl: "https://github.com/fastploy/example-node-app.git",
            gitUsername: "user",
            gitToken: "token",
        });

        expect(gitCall("ls-remote")?.[0]).toEqual([
            ...githubPin,
            "ls-remote",
            "--symref",
            "--",
            "https://user:token@github.com/fastploy/example-node-app.git",
            "HEAD",
            "refs/heads/*",
        ]);
        expect(sshCommand("ls-remote")).toBeUndefined();
    });

    it("uses and cleans up the app SSH key for SSH remote branch lookup", async () => {
        vi.mocked(appGitSshKeyService.writePrivateKeyToTempFile).mockResolvedValue("/tmp/id_ed25519");
        gitMock.mockResolvedValue("1111111111111111111111111111111111111111\trefs/heads/main");

        await gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT_SSH",
            gitUrl: "git@github.com:fastploy/example-node-app.git",
        });

        expect(sshCommand("ls-remote")).toBe(
            "ssh -i '/tmp/id_ed25519' -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o 'UserKnownHostsFile=\"/tmp/known_hosts\"' -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4",
        );
        expect(gitCall("ls-remote")?.[0]).toEqual([
            "ls-remote",
            "--symref",
            "--",
            "git@github.com:fastploy/example-node-app.git",
            "HEAD",
            "refs/heads/*",
        ]);
        expect(appGitSshKeyService.cleanupTempKeyFile).toHaveBeenCalledWith("app-1");
    });

    it("maps remote branch lookup git failures to service errors", async () => {
        gitMock.mockRejectedValue(new Error("Repository not found"));

        await expect(
            gitService.listRemoteBranches({
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/missing.git",
            }),
        ).rejects.toThrow(ServiceException);
        await expect(
            gitService.listRemoteBranches({
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/missing.git",
            }),
        ).rejects.toThrow("Git repository not found. Please check the repository URL.");
    });

    it("says what an unknown git failure reported, without the error's type name", async () => {
        gitMock.mockRejectedValue(new Error("unexpected disconnect while reading sideband packet"));

        const listed = gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT",
            gitUrl: "https://github.com/fastploy/missing.git",
        });

        await expect(listed).rejects.toThrow(
            /^Error while connecting to the git repository: unexpected disconnect while reading sideband packet$/,
        );
    });

    it("refuses a remote that resolves outside the public internet before running git", async () => {
        dnsLookup.mockResolvedValue([
            { address: "140.82.112.3", family: 4 },
            { address: "10.0.0.5", family: 4 },
        ]);
        const refused = "git.example.test resolves to 10.0.0.5, which is not a public internet address.";

        await expect(
            gitService.listRemoteBranches({
                id: "app-1",
                sourceType: "GIT_SSH",
                gitUrl: "git@git.example.test:repo.git",
            }),
        ).rejects.toThrow(refused);
        await expect(
            gitService.openGitContext(
                { id: "app-1", sourceType: "GIT", gitUrl: "https://git.example.test/repo.git" } as AppExecutionModel,
                async () => undefined,
            ),
        ).rejects.toThrow(refused);
        expect(gitMock).not.toHaveBeenCalled();
        expect(appGitSshKeyService.writePrivateKeyToTempFile).not.toHaveBeenCalled();
    });

    it("pins HTTPS remotes to every address it checked", async () => {
        dnsLookup.mockResolvedValue([
            { address: "140.82.112.3", family: 4 },
            { address: "2606:50c0:8000::153", family: 6 },
        ]);

        await gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT",
            gitUrl: "https://git.example.test:8443/repo.git",
        });

        expect(dnsLookup).toHaveBeenCalledWith("git.example.test", { all: true });
        expect(gitCall("ls-remote")?.[0].slice(0, 2)).toEqual([
            "-c",
            "http.curloptResolve=git.example.test:8443:140.82.112.3,[2606:50c0:8000::153]",
        ]);
    });

    it("checks SSH hosts and IP literals without pinning them", async () => {
        await gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT_SSH",
            gitUrl: "ssh://git@git.example.test:2222/repo.git",
        });
        expect(dnsLookup).toHaveBeenCalledWith("git.example.test", { all: true });
        expect(gitCall("ls-remote")?.[0][0]).toBe("ls-remote");

        vi.clearAllMocks();
        await gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT",
            gitUrl: "https://140.82.112.3/repo.git",
        });
        expect(dnsLookup).not.toHaveBeenCalled();
        expect(gitCall("ls-remote")?.[0][0]).toBe("ls-remote");

        await expect(
            gitService.listRemoteBranches({ id: "app-1", sourceType: "GIT", gitUrl: "https://10.0.0.5/repo.git" }),
        ).rejects.toThrow("10.0.0.5 is not a public internet address.");
    });

    it.each(["git://git.example.test/repo.git", "file:///srv/repo.git"])("refuses the %s remote", async (gitUrl) => {
        await expect(gitService.listRemoteBranches({ id: "app-1", sourceType: "GIT_SSH", gitUrl })).rejects.toThrow(
            "Git repositories must use HTTPS or SSH.",
        );
        expect(gitMock).not.toHaveBeenCalled();
    });

    it("detects a root Dockerfile for a Git source", async () => {
        mockClone(async (repoPath) => {
            await fs.promises.mkdir(repoPath, { recursive: true });
            await fs.promises.writeFile(path.join(repoPath, "Dockerfile"), "FROM node:22-alpine");
        });

        await expect(
            gitService.detectDockerfilePath({
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/example-node-app.git",
                gitBranch: "main",
            }),
        ).resolves.toBe("./Dockerfile");
    });

    it("detects the shortest nested Dockerfile when the repo root has none", async () => {
        mockClone(async (repoPath) => {
            await fs.promises.mkdir(path.join(repoPath, "zeta"), { recursive: true });
            await fs.promises.mkdir(path.join(repoPath, "api"), { recursive: true });
            await fs.promises.mkdir(path.join(repoPath, "node_modules", "a"), { recursive: true });
            await fs.promises.writeFile(path.join(repoPath, "zeta", "Dockerfile"), "FROM node:22-alpine");
            await fs.promises.writeFile(path.join(repoPath, "api", "Dockerfile"), "FROM node:22-alpine");
            await fs.promises.writeFile(path.join(repoPath, "node_modules", "a", "Dockerfile"), "FROM node:22-alpine");
        });

        await expect(
            gitService.detectDockerfilePath({
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/example-node-app.git",
                gitBranch: "main",
            }),
        ).resolves.toBe("./api/Dockerfile");
    });

    it("finds no Dockerfile when the branch has none", async () => {
        mockClone(async (repoPath) => {
            await fs.promises.mkdir(path.join(repoPath, "src"), { recursive: true });
            await fs.promises.writeFile(path.join(repoPath, "src", "index.ts"), "export {};");
        });

        await expect(
            gitService.detectDockerfilePath({
                id: "app-1",
                sourceType: "GIT",
                gitUrl: "https://github.com/fastploy/example-node-app.git",
                gitBranch: "main",
            }),
        ).resolves.toBeUndefined();
    });

    it.each([
        [
            ["api/Dockerfile", "hello/Dockerfile"],
            "There is no Dockerfile at web/Dockerfile on qa. The path starts at the repository's root; the branch has api/Dockerfile, hello/Dockerfile.",
        ],
        [[], "There is no Dockerfile on qa. Add one, or switch the build to Automatic."],
    ])("fails a missing Dockerfile for good and names the branch's Dockerfiles (%j)", async (files, message) => {
        mockClone(async (repoPath) => {
            for (const file of files) {
                await fs.promises.mkdir(path.join(repoPath, path.dirname(file)), { recursive: true });
                await fs.promises.writeFile(path.join(repoPath, file), "FROM node:22-alpine");
            }
        });
        const app = {
            id: "app-1",
            sourceType: "GIT",
            gitUrl: "https://github.com/fastploy/example-node-app.git",
            gitBranch: "qa",
            dockerfilePath: "web/Dockerfile",
        };

        const check = gitService.openGitContext(app as never, (ctx) => ctx.checkIfDockerfileExists());

        await expect(check).rejects.toThrow(message);
        await expect(check).rejects.toBeInstanceOf(DeploymentFailedException);
        await expect(check).rejects.toMatchObject({ stage: "BUILD" });
    });
});

it.each([
    ["x-access-token", 2],
    ["deploy-user", 1],
])("clones again only when GitHub refuses a GitHub App token it just minted (%s)", async (gitUsername, clones) => {
    vi.clearAllMocks();
    dnsLookup.mockResolvedValue([{ address: "140.82.112.3", family: 4 }]);
    let refusals = 1;
    gitMock.mockImplementation(async (args) => {
        if (args.includes("clone") && refusals-- > 0) throw new Error("remote: Repository not found.");
        return "";
    });
    const app = {
        id: "app-1",
        sourceType: "GIT",
        gitUrl: "https://github.com/acme/web.git",
        gitUsername,
        gitToken: "token",
        gitBranch: "main",
    };

    const opened = gitService.openGitContext(app as never, async () => "cloned");

    await (clones === 2
        ? expect(opened).resolves.toBe("cloned")
        : expect(opened).rejects.toThrow("Git repository not found."));
    expect(gitMock.mock.calls.filter(([args]) => args.includes("clone"))).toHaveLength(clones);
});

it("quotes known-hosts filenames for both the shell and OpenSSH option parser", async () => {
    vi.clearAllMocks();
    gitMock.mockResolvedValue("");
    dnsLookup.mockResolvedValue([{ address: "140.82.112.3", family: 4 }]);
    vi.mocked(appGitSshKeyService.writePrivateKeyToTempFile).mockResolvedValue("/tmp/trusted hosts/id_ed25519");
    await gitService.listRemoteBranches({
        id: "app-1",
        sourceType: "GIT_SSH",
        gitUrl: "git@git.example.test:repo.git",
    });
    expect(sshCommand("ls-remote")).toEqual(
        expect.stringContaining(`-o 'UserKnownHostsFile="/tmp/trusted hosts/known_hosts"'`),
    );
});

it("gives up on a remote that never answers and says so", async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    dnsLookup.mockResolvedValue([{ address: "140.82.112.3", family: 4 }]);
    gitMock.mockReturnValue(new Promise(() => undefined));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
        const listed = gitService.listRemoteBranches({
            id: "app-1",
            sourceType: "GIT",
            gitUrl: "https://github.com/fastploy/example-node-app.git",
        });
        const assertion = expect(listed).rejects.toThrow("did not answer within 10 minutes");
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        await assertion;
        expect(gitMock.mock.calls[0][1].timeout).toBe(10 * 60_000);
        // HTTPS transfers that stall end sooner, and redirects stay off.
        expect(gitOptions.at(-1)).toEqual([
            "-c",
            "http.followRedirects=false",
            "-c",
            "http.lowSpeedLimit=1000",
            "-c",
            "http.lowSpeedTime=60",
        ]);
    } finally {
        vi.useRealTimers();
    }
});
