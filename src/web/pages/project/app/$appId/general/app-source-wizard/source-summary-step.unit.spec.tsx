import { cleanup, render, screen } from "@testing-library/react";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import { SourceSummaryStep } from "./source-summary-step";

function renderSummary(
    formData: Partial<AppSourceInfoInputModel>,
    props: { variableCount?: number; publicKey?: string } = {},
) {
    render(
        <SourceSummaryStep
            formData={{ buildMethod: "AUTOMATIC", ...formData } as AppSourceInfoInputModel}
            showGitToken
            setShowGitToken={vi.fn()}
            showRegistryPassword={false}
            setShowRegistryPassword={vi.fn()}
            {...props}
        />,
    );
}
const row = (label: string) => screen.getByText(label).nextElementSibling?.textContent;

afterEach(cleanup);

it("summarizes a Git HTTPS source with its credentials and root directory", () => {
    renderSummary(
        {
            sourceType: "GIT",
            gitUrl: "https://git.example.com/repo.git",
            gitBranch: "main",
            gitUsername: "git",
            gitToken: "token",
        },
        { variableCount: 2 },
    );
    expect(row("Source type")).toBe("Git HTTPS");
    expect(row("Git URL")).toBe("https://git.example.com/repo.git");
    expect(row("Build method")).toBe("Automatic");
    expect(row("Root directory")).toBe("Repository root");
    expect(row("Git credentials")).toBe("git");
    expect(screen.getByText("token")).toBeTruthy();
    expect(row("Variables")).toBe("2 variables");
});

it("summarizes a Git connection without a token row", () => {
    renderSummary(
        { sourceType: "GIT", gitConnectionId: "connection", rootDirectory: " apps/web " },
        { variableCount: 1 },
    );
    expect(row("Git credentials")).toBe("Git Connection selected");
    expect(row("Root directory")).toBe("apps/web");
    expect(screen.queryByText("Git password or token")).toBeNull();
    expect(row("Variables")).toBe("1 variable");
});

it("summarizes a GitHub repository built from a Dockerfile", () => {
    renderSummary(
        {
            sourceType: "GITHUB",
            buildMethod: "DOCKERFILE",
            githubRepositoryOwner: "team",
            githubRepositoryName: "repo",
        },
        { variableCount: 0 },
    );
    expect(row("Build method")).toBe("Dockerfile");
    expect(row("Dockerfile path")).toBe("./Dockerfile");
    expect(row("GitHub repository")).toBe("team/repo");
    expect(row("Variables")).toBe("None");
});

it.each([
    ["ssh-ed25519 key", "Deploy key generated"],
    [undefined, "Not generated"],
])("summarizes the deploy key of a Git SSH source (%s)", (publicKey, expected) => {
    renderSummary(
        { sourceType: "GIT_SSH", dockerfilePath: "./web.Dockerfile", buildMethod: "DOCKERFILE" },
        { publicKey },
    );
    expect(row("Deploy key")).toBe(expected);
    expect(row("Dockerfile path")).toBe("./web.Dockerfile");
    expect(screen.queryByText("Variables")).toBeNull();
});

it("summarizes a container image with its registry access", () => {
    renderSummary({ sourceType: "CONTAINER", containerImageSource: "nginx:1", containerRegistryUsername: "me" });
    expect(row("Image name")).toBe("nginx:1");
    expect(row("Pulled with")).toBe("Username me");
    expect(screen.getByText("Registry password")).toBeTruthy();
    cleanup();
    renderSummary({ sourceType: "CONTAINER", containerRegistryConnectionId: "registry" });
    expect(row("Pulled with")).toBe("The chosen Container Registry");
    expect(screen.queryByText("Registry password")).toBeNull();
    cleanup();
    renderSummary({ sourceType: "CONTAINER", containerRegistryConnectionId: "" });
    expect(row("Pulled with")).toBe("The best matching Container Registry");
    cleanup();
    renderSummary({ sourceType: "CONTAINER", containerRegistryConnectionId: null });
    expect(row("Pulled with")).toBe("Username not set");
});
