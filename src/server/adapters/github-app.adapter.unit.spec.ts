import { generateKeyPairSync } from "node:crypto";
import githubAppAdapter, { GitHubRequestError } from "./github-app.adapter";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
});

describe("GitHubAppAdapter", () => {
    beforeEach(() => {
        vi.stubEnv("GITHUB_APP_ID", "12345");
        vi.stubEnv("GITHUB_APP_SLUG", "fastploy-development");
        vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.client");
        vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "client-secret");
        vi.stubEnv("GITHUB_APP_PRIVATE_KEY", privateKey.toString());
        vi.stubEnv("GITHUB_APP_WEBHOOK_SECRET", "webhook-secret");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("mints a repository-scoped installation token without assuming token length", async () => {
        const token = "ghs_12345_eyJhbGciOiJub25lIn0.new-format";
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(JSON.stringify({ token }), {
                status: 201,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(githubAppAdapter.createInstallationToken("145980159", "987654321")).resolves.toBe(token);
        expect(fetchMock).toHaveBeenCalledOnce();
        const [url, init] = fetchMock.mock.calls[0];
        expect(init).toBeDefined();
        const headers = init?.headers as Record<string, string>;
        expect(url).toBe("https://api.github.com/app/installations/145980159/access_tokens");
        expect(init?.body).toBe(JSON.stringify({ repository_ids: [987654321] }));
        expect(headers["X-GitHub-Api-Version"]).toBe("2026-03-10");
        expect(headers.Authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/);
    });

    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

    it("gives GitHub ten seconds to answer when it exchanges a person's code", async () => {
        const signal = AbortSignal.abort();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(json({ access_token: "ghu_x" }))
            .mockResolvedValueOnce(json({ error: "bad_verification_code" }));
        const exchange = () => githubAppAdapter.exchangeUserCode("code", "https://fastploy.test/callback");

        await expect(exchange()).resolves.toBe("ghu_x");
        expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
        expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
        await expect(exchange()).rejects.toThrow("GitHub authorization failed: bad_verification_code");
    });

    it("lets only the person themselves own a personal account", async () => {
        vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ id: 7 }));
        const own = (id: number) =>
            githubAppAdapter.userOwnsAccount("ghu_x", { id: 1, account: { id, login: "ada", type: "User" } });
        await expect(own(7)).resolves.toBe(true);
        await expect(own(8)).resolves.toBe(false);
    });

    it("lets someone own an organization's installation only when they administer every repository it grants", async () => {
        const installation = { id: 77, account: { id: 900, login: "acme", type: "Organization" } };
        const repository = (id: number, admin = true) => ({ id, permissions: { admin, push: true, pull: true } });
        const granted = Array.from({ length: 100 }, (_, index) => repository(index));
        const answer = (theirs: unknown[], all = [...granted, repository(100)]) =>
            vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                const path = String(url);
                if (path.endsWith("/access_tokens")) return json({ token: "ghs_x" });
                const page = Number(new URL(path).searchParams.get("page"));
                const list = path.includes("/user/installations/77/") ? theirs : all;
                return json({ total_count: list.length, repositories: list.slice((page - 1) * 100, page * 100) });
            });
        const owns = () => githubAppAdapter.userOwnsAccount("ghu_x", installation);

        const fetchMock = answer([...granted, repository(100)]);
        await expect(owns()).resolves.toBe(true);
        expect(fetchMock).toHaveBeenCalledWith(
            "https://api.github.com/user/installations/77/repositories?per_page=100&page=2",
            expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer ghu_x" }) }),
        );
        answer([...granted, repository(100, false)]);
        await expect(owns()).resolves.toBe(false);
        answer([repository(5)]);
        await expect(owns()).resolves.toBe(false);
        answer([], []);
        await expect(owns()).resolves.toBe(false);
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            const path = String(url);
            if (path.includes("/user/installations/")) return new Response(null, { status: 404 });
            return json(path.endsWith("/access_tokens") ? { token: "t" } : { repositories: [repository(1)] });
        });
        await expect(owns()).resolves.toBe(false);
    });

    it("lists every installation the person reaches, page by page, with their own token", async () => {
        const installations = Array.from({ length: 101 }, (_, id) => ({ id, account: { login: `account-${id}` } }));
        const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            const page = Number(new URL(String(url)).searchParams.get("page"));
            return json({ total_count: 101, installations: installations.slice((page - 1) * 100, page * 100) });
        });
        await expect(githubAppAdapter.listUserInstallations("ghu_x")).resolves.toEqual(installations);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenLastCalledWith(
            "https://api.github.com/user/installations?per_page=100&page=2",
            expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer ghu_x" }) }),
        );
        expect(githubAppAdapter.getClientId()).toBe("Iv1.client");
    });

    it("treats any other kind of account as owned by nobody", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        await expect(
            githubAppAdapter.userOwnsAccount("ghu_x", { id: 1, account: { id: 1, login: "acme", type: "Enterprise" } }),
        ).resolves.toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([404, 403, 500])("preserves HTTP %s for installation reconciliation", async (status) => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
        // A 5xx read is tried three times, after 300 and 600 ms.
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            const read = expect(githubAppAdapter.getInstallation("123")).rejects.toSatisfy(
                (error) => error instanceof GitHubRequestError && error.status === status,
            );
            await vi.runAllTimersAsync();
            await read;
        } finally {
            vi.useRealTimers();
        }
        expect(fetchMock).toHaveBeenCalledTimes(status === 500 ? 3 : 1);
    });

    it("tries a read again after a GitHub 5xx, but never posts a check run twice", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(null, { status: 502 }))
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ id: 123, account: { login: "acme", type: "Organization" } }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                }),
            );
        await expect(githubAppAdapter.getInstallation("123")).resolves.toMatchObject({ id: 123 });
        expect(fetchMock).toHaveBeenCalledTimes(2);

        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ token: "ghs_token" }), {
                    status: 201,
                    headers: { "Content-Type": "application/json" },
                }),
            )
            .mockResolvedValueOnce(new Response(null, { status: 500 }));
        await expect(
            githubAppAdapter.createCheckRun("1", "2", "acme", "shop", {
                headSha: "abc",
                name: "Fastploy",
                conclusion: "success",
                title: "Plan",
                summary: "ok",
            } as never),
        ).rejects.toMatchObject({ status: 500 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("posts a completed check on a commit with a repository-scoped token", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 1 }), { status: 201 }));

        await githubAppAdapter.createCheckRun("145980159", "42", "acme", "shop", {
            headSha: "a".repeat(40),
            name: "Fastploy plan (Production)",
            conclusion: "neutral",
            title: "Changes 1 service in Production",
            summary: "x".repeat(70_000),
        });

        const [url, init] = fetchMock.mock.calls[1];
        expect(url).toBe("https://api.github.com/repos/acme/shop/check-runs");
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({
            name: "Fastploy plan (Production)",
            head_sha: "a".repeat(40),
            status: "completed",
            conclusion: "neutral",
            output: { title: "Changes 1 service in Production" },
        });
        expect(body.output.summary).toHaveLength(65_000);
        expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer ghs_token");
    });

    it("reads a pull request's state and head with a repository-scoped token", async () => {
        const pullRequest = { state: "closed", head: { sha: "a".repeat(40), ref: "feature/checkout" } };
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(pullRequest), { status: 200 }));

        await expect(githubAppAdapter.getPullRequest("145980159", "42", "acme", "shop", 12)).resolves.toEqual(
            pullRequest,
        );

        const [url, init] = fetchMock.mock.calls[1];
        expect(url).toBe("https://api.github.com/repos/acme/shop/pulls/12");
        expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer ghs_token");
    });

    it("reads the commit a branch points at, its name's slashes kept", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 }))
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ name: "release/1", commit: { sha: "b".repeat(40) } }), { status: 200 }),
            );

        await expect(githubAppAdapter.getBranchHead("145980159", "42", "acme", "shop", "release/1")).resolves.toBe(
            "b".repeat(40),
        );
        expect(fetchMock.mock.calls[1][0]).toBe("https://api.github.com/repos/acme/shop/branches/release/1");
    });

    it("reads a commit's message", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 }))
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ commit: { message: "Add the pricing page" } }), { status: 200 }),
            );

        await expect(githubAppAdapter.getCommitMessage("145980159", "42", "acme", "shop", "abc123")).resolves.toBe(
            "Add the pricing page",
        );
        expect(fetchMock.mock.calls[1][0]).toBe("https://api.github.com/repos/acme/shop/commits/abc123");
    });

    it("commits a file on a new branch from a commit, or from a branch's head, and opens a pull request", async () => {
        const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(json({ token: "ghs_token" }, 201))
            .mockResolvedValueOnce(json({ ref: "refs/heads/fastploy/web" }, 201))
            .mockResolvedValueOnce(json({ content: {} }));
        await githubAppAdapter.commitFile("145980159", "42", "acme", "shop", {
            base: "main",
            from: "c".repeat(40),
            branch: "fastploy/web",
            path: "./deploy/fastploy.yaml",
            content: "version: 1\n",
            message: "Set web's replicas to 3 in fastploy.yaml",
            blobSha: "blob",
        });
        const calls = fetchMock.mock.calls.map(([url, init]) => [
            url,
            init?.method,
            init?.body && JSON.parse(String(init.body)),
        ]);
        expect(calls.slice(1)).toEqual([
            [
                "https://api.github.com/repos/acme/shop/git/refs",
                "POST",
                { ref: "refs/heads/fastploy/web", sha: "c".repeat(40) },
            ],
            [
                "https://api.github.com/repos/acme/shop/contents/deploy/fastploy.yaml",
                "PUT",
                {
                    message: "Set web's replicas to 3 in fastploy.yaml",
                    content: Buffer.from("version: 1\n").toString("base64"),
                    branch: "fastploy/web",
                    sha: "blob",
                },
            ],
        ]);

        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(json({ token: "ghs_token" }, 201))
            .mockResolvedValueOnce(json({ object: { sha: "d".repeat(40) } }))
            .mockResolvedValueOnce(json({}, 201))
            .mockResolvedValueOnce(json({ content: {} }, 201))
            .mockResolvedValueOnce(json({ token: "ghs_token" }, 201))
            .mockResolvedValueOnce(json({ html_url: "https://github.com/acme/shop/pull/7", number: 7 }, 201));
        await githubAppAdapter.commitFile("145980159", "42", "acme", "shop", {
            base: "release/2026",
            branch: "fastploy/new",
            path: "fastploy.yaml",
            content: "version: 1\n",
            message: "Add fastploy.yaml",
        });
        expect(fetchMock.mock.calls[1][0]).toBe("https://api.github.com/repos/acme/shop/git/ref/heads/release/2026");
        expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).sha).toBe("d".repeat(40));
        expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body)).sha).toBeUndefined();
        const pullRequest = { base: "main", head: "fastploy/new", title: "Add fastploy.yaml", body: "Why" };
        await expect(
            githubAppAdapter.createPullRequest("145980159", "42", "acme", "shop", pullRequest),
        ).resolves.toEqual({
            url: "https://github.com/acme/shop/pull/7",
            number: 7,
        });
        expect(fetchMock.mock.calls[5][0]).toBe("https://api.github.com/repos/acme/shop/pulls");
        expect(JSON.parse(String(fetchMock.mock.calls[5][1]?.body))).toEqual(pullRequest);
    });

    it("edits a pull request comment in place, and posts a new one when there is none or it was deleted", async () => {
        const token = () => new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 });
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 5 }), { status: 200 }))
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 6 }), { status: 201 }))
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 }));
        const write = (commentId: string | null) =>
            githubAppAdapter.writePullRequestComment("145980159", "42", "acme", "shop", {
                pullRequest: 12,
                commentId,
                body: "Running",
                marker: "preview stack-1",
            });

        await expect(write("5")).resolves.toBe("5");
        expect(fetchMock.mock.calls[1][0]).toBe("https://api.github.com/repos/acme/shop/issues/comments/5");
        expect(fetchMock.mock.calls[1][1]).toMatchObject({
            method: "PATCH",
            body: JSON.stringify({ body: "Running\n\n<!-- preview stack-1 -->" }),
        });

        await expect(write("5")).resolves.toBe("6");
        expect(fetchMock.mock.calls[4][0]).toBe("https://api.github.com/repos/acme/shop/issues/12/comments");
        expect(fetchMock.mock.calls[4][1]).toMatchObject({ method: "POST" });

        await expect(write("5")).rejects.toMatchObject({ status: 403 });
        expect(fetchMock).toHaveBeenCalledTimes(7);
    });

    it("finds its marked comment when no ID was saved, so a second process edits it instead of posting again", async () => {
        const token = () => new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 });
        const listed = (comments: { id: number; body: string }[]) =>
            new Response(JSON.stringify(comments), { status: 200 });
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(
                listed([
                    { id: 3, body: "LGTM" },
                    { id: 9, body: "Deploying\n\n<!-- preview stack-1 -->" },
                ]),
            )
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 9 }), { status: 200 }))
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(listed([{ id: 9, body: "Deploying\n\n<!-- preview stack-2 -->" }]))
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 10 }), { status: 201 }));
        const write = () =>
            githubAppAdapter.writePullRequestComment("145980159", "42", "acme", "shop", {
                pullRequest: 12,
                commentId: null,
                body: "Running",
                marker: "preview stack-1",
            });

        await expect(write()).resolves.toBe("9");
        expect(fetchMock.mock.calls[1][0]).toBe(
            "https://api.github.com/repos/acme/shop/issues/12/comments?per_page=100",
        );
        expect(fetchMock.mock.calls[2][0]).toBe("https://api.github.com/repos/acme/shop/issues/comments/9");
        expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: "PATCH" });

        // Another Stack's preview comment on the same pull request is not this one's.
        await expect(write()).resolves.toBe("10");
        expect(fetchMock.mock.calls[5][1]).toMatchObject({ method: "POST" });
    });

    it("keeps GitHub's 403 when the installation cannot write, without trying again", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 }))
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 }),
            );
        await expect(
            githubAppAdapter.commitFile("145980159", "42", "acme", "shop", {
                base: "main",
                from: "c".repeat(40),
                branch: "fastploy/web",
                path: "fastploy.yaml",
                content: "",
                message: "m",
            }),
        ).rejects.toMatchObject({ status: 403 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("refuses a path that leaves the repository's file before it writes or reads anything", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const commit = { base: "main", from: "c".repeat(40), branch: "fastploy/web", content: "", message: "m" };
        for (const path of [
            "../../hooks",
            "deploy/../../x.yaml",
            "/fastploy.yaml",
            "deploy//x.yaml",
            "a\\b.yaml",
            "./.",
        ]) {
            await expect(
                githubAppAdapter.commitFile("145980159", "42", "acme", "shop", { ...commit, path }),
            ).rejects.toThrow(`${path} is not a path inside the repository.`);
            await expect(
                githubAppAdapter.readRepositoryFile("145980159", "42", "acme", "shop", "main", path),
            ).rejects.toThrow("is not a path inside the repository.");
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("creates a deployment of a commit and posts its statuses once each, with a repository-scoped token", async () => {
        const token = () => new Response(JSON.stringify({ token: "ghs_token" }), { status: 201 });
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 9_007_199_254 }), { status: 201 }))
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(new Response(JSON.stringify({ id: 2 }), { status: 201 }))
            .mockResolvedValueOnce(token())
            .mockResolvedValueOnce(new Response(null, { status: 502 }));

        await expect(
            githubAppAdapter.createDeployment("145980159", "42", "acme", "shop", {
                ref: "a".repeat(40),
                environment: "Preview / web · PR #3",
                transient: true,
                production: false,
            }),
        ).resolves.toBe("9007199254");
        const [url, init] = fetchMock.mock.calls[1];
        expect(url).toBe("https://api.github.com/repos/acme/shop/deployments");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
            ref: "a".repeat(40),
            environment: "Preview / web · PR #3",
            auto_merge: false,
            required_contexts: [],
            transient_environment: true,
            production_environment: false,
        });
        expect(fetchMock.mock.calls[0][1]?.body).toBe(JSON.stringify({ repository_ids: [42] }));

        await githubAppAdapter.createDeploymentStatus("145980159", "42", "acme", "shop", "9007199254", {
            state: "failure",
            description: "x".repeat(200),
            environmentUrl: "https://web.acme.fastploy.app",
            logUrl: "https://fastploy.example/p/e/a/deployments?logs=d",
        });
        const [statusUrl, statusInit] = fetchMock.mock.calls[3];
        expect(statusUrl).toBe("https://api.github.com/repos/acme/shop/deployments/9007199254/statuses");
        expect(JSON.parse(String(statusInit?.body))).toEqual({
            state: "failure",
            description: "x".repeat(140),
            environment_url: "https://web.acme.fastploy.app",
            log_url: "https://fastploy.example/p/e/a/deployments?logs=d",
        });
        expect((statusInit?.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer ghs_token");

        // A status is posted once, even when GitHub answers 5xx, so it never appears twice.
        await expect(
            githubAppAdapter.createDeploymentStatus("1", "2", "acme", "shop", "3", {
                state: "success",
                description: "Deployed",
            }),
        ).rejects.toMatchObject({ status: 502 });
        expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    describe("sameFolders", () => {
        const folder = (path: string, sha: string) => ({ path, type: "tree", sha });
        // Three commits of a monorepo: head changed apps/api, the README and added apps/new; empty changed nothing.
        const trees: Record<string, { sha: string; tree: { path: string; type: string; sha: string }[] }> = {
            base: { sha: "root-1", tree: [folder("apps", "apps-1"), { path: "README.md", type: "blob", sha: "r1" }] },
            head: { sha: "root-2", tree: [folder("apps", "apps-2"), { path: "README.md", type: "blob", sha: "r2" }] },
            empty: { sha: "root-1", tree: [folder("apps", "apps-1"), { path: "README.md", type: "blob", sha: "r1" }] },
            "apps-1": { sha: "apps-1", tree: [folder("web", "web-1"), folder("api", "api-1")] },
            "apps-2": { sha: "apps-2", tree: [folder("web", "web-1"), folder("api", "api-2"), folder("new", "new-1")] },
            "api-1": { sha: "api-1", tree: [] },
            "api-2": { sha: "api-2", tree: [] },
        };
        const fakeGitHub = (failing?: string) =>
            vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
                const url = String(input);
                if (url.endsWith("/access_tokens")) return Response.json({ token: "ghs_token" }, { status: 201 });
                const sha = url.split("/git/trees/")[1];
                return sha === failing ? new Response(null, { status: 404 }) : Response.json(trees[sha]);
            });
        const same = (folders: string[], commits: [string, string] = ["base", "head"]) =>
            githubAppAdapter.sameFolders("145980159", "42", "acme", "shop", commits, folders);
        const reads = (fetchMock: ReturnType<typeof fakeGitHub>) =>
            fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/git/trees/"));

        it("walks each folder's path one tree at a time and stops where both commits agree", async () => {
            const fetchMock = fakeGitHub();
            await expect(same(["apps/web"])).resolves.toBe(true);
            expect(reads(fetchMock)).toEqual([
                "https://api.github.com/repos/acme/shop/git/trees/base",
                "https://api.github.com/repos/acme/shop/git/trees/head",
                "https://api.github.com/repos/acme/shop/git/trees/apps-1",
                "https://api.github.com/repos/acme/shop/git/trees/apps-2",
            ]);
            await expect(same(["apps/api"])).resolves.toBe(false);
            await expect(same(["apps/web", "apps/api"])).resolves.toBe(false);
            await expect(same(["."])).resolves.toBe(false);
            await expect(same([".", "apps/web"], ["base", "empty"])).resolves.toBe(true);
        });

        it("counts a folder missing at either commit, or a file in its place, as changed", async () => {
            fakeGitHub();
            await expect(same(["apps/new"])).resolves.toBe(false);
            await expect(same(["apps/new"], ["head", "base"])).resolves.toBe(false);
            await expect(same(["README.md"])).resolves.toBe(false);
        });

        it("fails when GitHub cannot read a tree", async () => {
            fakeGitHub("apps-2");
            await expect(same(["apps/web"])).rejects.toBeInstanceOf(GitHubRequestError);
        });
    });
});
