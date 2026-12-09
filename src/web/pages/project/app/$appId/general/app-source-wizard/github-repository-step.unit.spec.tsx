import { render as baseRender, cleanup, fireEvent, screen } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import { GitHubRepositoryStep } from "./github-repository-step";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const installation = (id: string, overrides: Partial<GitHubInstallationViewModel> = {}) => ({
    id,
    installationId: `9${id}`,
    accountLogin: `acme-${id}`,
    accountType: "Organization",
    repositorySelection: "selected",
    suspendedAt: null,
    removedAt: null,
    ...overrides,
});

function renderStep(installations: GitHubInstallationViewModel[], githubAppInstallationId = "") {
    const handlers = { onInstallationChange: vi.fn(), onRepositoryChange: vi.fn(), onRetry: vi.fn() };
    render(
        <GitHubRepositoryStep
            formData={{ sourceType: "GITHUB", githubAppInstallationId } as AppSourceInfoInputModel}
            installations={installations}
            repositories={[]}
            isLoading={false}
            error={null}
            {...handlers}
        />,
    );
    return handlers;
}

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it("asks for GitHub to be connected, or installed again when GitHub dropped every account", () => {
    renderStep([]);
    expect(screen.getByText("Connect GitHub first")).toBeTruthy();
    cleanup();
    renderStep([installation("a", { removedAt: new Date() }), installation("b", { suspendedAt: new Date() })]);
    expect(screen.getByText("Install the GitHub App again")).toBeTruthy();
    expect(screen.getByText(/An Organization owner or admin does this under Integrations/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Integrations" }).getAttribute("href")).toBe("/settings/integrations");
});

it("picks the only GitHub account, since there is nothing to choose", () => {
    const { onInstallationChange } = renderStep([installation("a"), installation("b", { removedAt: new Date() })]);
    expect(onInstallationChange).toHaveBeenCalledWith("a");
    cleanup();
    expect(renderStep([installation("a"), installation("b")]).onInstallationChange).not.toHaveBeenCalled();
});

it("says where to give the app access to a missing repository, and reloads the list", () => {
    const { onRetry } = renderStep([installation("a"), installation("b")], "b");
    expect(screen.getByText("No repository matches.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Give the Fastploy GitHub App access to it" }).getAttribute("href")).toBe(
        "https://github.com/organizations/acme-b/settings/installations/9b",
    );
    fireEvent.click(screen.getByRole("button", { name: "reload the list" }));
    expect(onRetry).toHaveBeenCalled();
});
