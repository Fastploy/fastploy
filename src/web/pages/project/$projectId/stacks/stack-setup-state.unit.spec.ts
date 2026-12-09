import { createStackSetupState, getStackSetupSource, stackSetupReducer } from "./stack-setup-state";

const repository = {
    id: "101",
    owner: "team",
    name: "api",
    fullName: "team/api",
    private: true,
    defaultBranch: "main",
};
function loadedSource() {
    const events: Parameters<typeof stackSetupReducer>[1][] = [
        { type: "source-type", value: "GITHUB", request: 0 },
        { type: "start", request: 1, selection: { kind: "account", id: "installation-1" } },
        { type: "result", request: 1, result: { kind: "repositories", items: [repository] } },
        { type: "start", request: 2, selection: { kind: "repository", id: repository.id } },
        { type: "result", request: 2, result: { kind: "branches", items: ["main", "preview"], branch: "main" } },
        { type: "result", request: 2, result: { kind: "files", items: ["compose.yaml"], path: "compose.yaml" } },
        {
            type: "result",
            request: 2,
            result: { kind: "file", content: "services: {}", path: "compose.yaml", commitSha: "commit-1" },
        },
        { type: "result", request: 2, result: { kind: "finished" } },
    ];
    return events.reduce(stackSetupReducer, createStackSetupState("starter"));
}

describe("Stack setup source transitions", () => {
    it("uses the Compose editor directly unless GitHub is connected", () => {
        const state = createStackSetupState("services: {}");
        const edited = stackSetupReducer(state, { type: "edit", patch: { sourceYaml: "pasted compose" } });
        expect(getStackSetupSource(edited)).toEqual({ sourceType: "INLINE", sourceYaml: "pasted compose" });
    });

    it("builds a GitHub draft only from a loaded branch, path and commit", () => {
        const connected = stackSetupReducer(createStackSetupState("starter"), {
            type: "source-type",
            value: "GITHUB",
            request: 0,
        });
        expect(getStackSetupSource(connected)).toBeUndefined();
        expect(getStackSetupSource(loadedSource())).toEqual({
            sourceType: "GITHUB",
            sourceYaml: "services: {}",
            githubAppInstallationId: "installation-1",
            githubRepositoryId: "101",
            githubRepositoryOwner: "team",
            githubRepositoryName: "api",
            gitBranch: "main",
            composePath: "compose.yaml",
            sourceCommitSha: "commit-1",
        });
    });

    it("clears dependent choices atomically and ignores the previous account's late results", () => {
        const state = stackSetupReducer(loadedSource(), {
            type: "start",
            request: 3,
            selection: { kind: "account", id: "installation-2" },
        });
        expect(state.github).toEqual({
            installationId: "installation-2",
            repositories: [],
            repositoryId: "",
            branches: [],
            branch: "",
            composeFiles: [],
            composePath: "",
            sourceCommitSha: "",
        });
        const stale = stackSetupReducer(state, {
            type: "result",
            request: 2,
            result: { kind: "repositories", items: [repository] },
        });
        expect(stale).toBe(state);
        expect(stackSetupReducer(state, { type: "result", request: 2, result: { kind: "finished" } })).toBe(state);
        expect(state.operation.loading).toBe(true);
    });

    it.each([
        { kind: "repository", id: "102" },
        { kind: "branch", branch: "preview" },
    ] satisfies Array<{ kind: "repository"; id: string } | { kind: "branch"; branch: string }>)(
        "invalidates the loaded file when selecting a different $kind",
        (selection) => {
            const state = stackSetupReducer(loadedSource(), { type: "start", request: 3, selection });
            expect(state.github.composePath).toBe("");
            expect(state.github.composeFiles).toEqual([]);
            expect(state.github.sourceCommitSha).toBe("");
            expect(getStackSetupSource(state)).toBeUndefined();
        },
    );

    it("does not pair an edited Compose path with an old commit", () => {
        const state = stackSetupReducer(loadedSource(), { type: "path", value: "new-compose.yaml", request: 3 });
        expect(getStackSetupSource(state)).toBeUndefined();
        const stale = stackSetupReducer(state, {
            type: "result",
            request: 2,
            result: { kind: "file", content: "stale", path: "compose.yaml", commitSha: "old" },
        });
        expect(stale).toBe(state);
    });

    it("keeps an inline draft when the previous GitHub file arrives late", () => {
        const state = stackSetupReducer(loadedSource(), { type: "source-type", value: "INLINE", request: 3 });
        const edited = stackSetupReducer(state, { type: "edit", patch: { sourceYaml: "new inline source" } });
        const stale = stackSetupReducer(edited, {
            type: "result",
            request: 2,
            result: { kind: "file", content: "stale", path: "compose.yaml", commitSha: "old" },
        });
        expect(getStackSetupSource(stale)).toEqual({ sourceType: "INLINE", sourceYaml: "new inline source" });
    });
});
