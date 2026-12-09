import type { GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import type { SaveStackDraftInput, StackAnalysis } from "@/shared/model/stack.model";

type GitHubSource = {
    installationId: string;
    repositories: GitHubRepositoryViewModel[];
    repositoryId: string;
    branches: string[];
    branch: string;
    composeFiles: string[];
    composePath: string;
    sourceCommitSha: string;
};
type SelectionChange =
    | { kind: "account"; id: string }
    | { kind: "repository"; id: string }
    | { kind: "branch"; branch: string }
    | { kind: "load" };
type LookupResult =
    | { kind: "repositories"; items: GitHubRepositoryViewModel[] }
    | { kind: "branches"; items: string[]; branch: string }
    | { kind: "files"; items: string[]; path: string }
    | { kind: "file"; content: string; path: string; commitSha: string }
    | { kind: "analysis"; analysis: StackAnalysis | undefined }
    | { kind: "finished" };

export type StackSetupState = {
    draft: { name: string; sourceType: "GITHUB" | "INLINE"; sourceYaml: string; envFile: string };
    github: GitHubSource;
    analysis: StackAnalysis | undefined;
    operation: { id: number; loading: boolean };
    setupTab: string;
};
export type StackSetupEvent =
    | { type: "start"; request: number; selection: SelectionChange }
    | { type: "result"; request: number; result: LookupResult }
    | { type: "edit"; patch: Partial<Pick<StackSetupState["draft"], "name" | "envFile" | "sourceYaml">> }
    | { type: "source-type"; value: "GITHUB" | "INLINE"; request: number }
    | { type: "path"; value: string; request: number }
    | { type: "tab"; value: string };

const emptyBranch = { branches: [], branch: "", composeFiles: [], composePath: "", sourceCommitSha: "" };
const emptyGitHubSource: GitHubSource = { installationId: "", repositories: [], repositoryId: "", ...emptyBranch };

export function createStackSetupState(sourceYaml: string): StackSetupState {
    return {
        draft: { name: "", sourceType: "INLINE", sourceYaml, envFile: "" },
        github: emptyGitHubSource,
        analysis: undefined,
        operation: { id: 0, loading: false },
        setupTab: "source",
    };
}

export function stackSetupReducer(state: StackSetupState, event: StackSetupEvent): StackSetupState {
    switch (event.type) {
        case "start":
            return {
                ...state,
                github: changeSelection(state.github, event.selection),
                operation: { id: event.request, loading: true },
            };
        case "result":
            return event.request === state.operation.id ? applyLookupResult(state, event.result) : state;
        case "edit":
            return { ...state, draft: { ...state.draft, ...event.patch }, analysis: undefined };
        case "source-type":
            return {
                ...state,
                draft: { ...state.draft, sourceType: event.value },
                analysis: undefined,
                operation: { id: event.request, loading: false },
            };
        case "path":
            return {
                ...state,
                github: { ...state.github, composePath: event.value, sourceCommitSha: "" },
                operation: { id: event.request, loading: false },
            };
        case "tab":
            return { ...state, setupTab: event.value };
    }
}

function changeSelection(source: GitHubSource, change: SelectionChange): GitHubSource {
    switch (change.kind) {
        case "account":
            return { ...emptyGitHubSource, installationId: change.id };
        case "repository":
            return { ...source, ...emptyBranch, repositoryId: change.id };
        case "branch":
            return { ...source, branch: change.branch, composeFiles: [], composePath: "", sourceCommitSha: "" };
        case "load":
            return source;
    }
}

function applyLookupResult(state: StackSetupState, result: LookupResult): StackSetupState {
    switch (result.kind) {
        case "repositories":
            return { ...state, github: { ...state.github, repositories: result.items } };
        case "branches":
            return { ...state, github: { ...state.github, branches: result.items, branch: result.branch } };
        case "files":
            return {
                ...state,
                github: { ...state.github, composeFiles: result.items, composePath: result.path, sourceCommitSha: "" },
            };
        case "file":
            return {
                ...state,
                draft: { ...state.draft, sourceYaml: result.content },
                github: { ...state.github, composePath: result.path, sourceCommitSha: result.commitSha },
                analysis: undefined,
            };
        case "analysis":
            return { ...state, analysis: result.analysis, setupTab: result.analysis ? "review" : state.setupTab };
        case "finished":
            return { ...state, operation: { ...state.operation, loading: false } };
    }
}

export function getGitHubStackSelection(source: GitHubSource) {
    const repository = source.repositories.find(({ id }) => id === source.repositoryId);
    if (!repository || !source.installationId) return undefined;
    return {
        githubAppInstallationId: source.installationId,
        githubRepositoryId: repository.id,
        githubRepositoryOwner: repository.owner,
        githubRepositoryName: repository.name,
    };
}

export function getStackSetupSource(state: StackSetupState): SaveStackDraftInput["source"] | undefined {
    const { sourceType, sourceYaml } = state.draft;
    if (sourceType === "INLINE") return { sourceType, sourceYaml };
    const selection = getGitHubStackSelection(state.github);
    const { branch, composePath, sourceCommitSha } = state.github;
    if (!selection || !branch || !composePath || !sourceCommitSha) return undefined;
    return { sourceType, ...selection, gitBranch: branch, composePath, sourceCommitSha, sourceYaml };
}
