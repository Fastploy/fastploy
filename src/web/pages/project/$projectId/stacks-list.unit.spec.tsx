import { render as baseRender, cleanup, screen } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { ProjectStackSummary } from "@/shared/contracts/app/projects";
import StacksList from "./stacks-list";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const stack = (overrides: Partial<ProjectStackSummary>): ProjectStackSummary => ({
    id: "stack",
    name: "shop",
    projectId: "project-1",
    environmentId: "env-1",
    sourceType: "INLINE",
    configurationMode: "FILE",
    lifecycleStatus: "IDLE",
    lifecycleError: null,
    drafts: [],
    deployments: [],
    members: [],
    ...overrides,
});

afterEach(cleanup);

describe("StacksList", () => {
    it("shows each Stack's latest state, falling back from lifecycle to deploy to draft", () => {
        render(
            <StacksList
                stacks={[
                    stack({
                        id: "a",
                        name: "deploying",
                        lifecycleStatus: "DEPLOYING",
                        members: [{ id: "m", appId: "app-m" }],
                    }),
                    {
                        ...stack({ id: "b", name: "deployed", deployments: [{ status: "DEPLOYED" }] }),
                        githubRepositoryOwner: "acme",
                        githubRepositoryName: "shop",
                    },
                    stack({ id: "c", name: "drafted", drafts: [{ status: "INVALID", updatedAt: new Date(0) }] }),
                    stack({
                        id: "d",
                        name: "empty",
                        members: [
                            { id: "x", appId: "app-x" },
                            { id: "y", appId: "app-y" },
                        ],
                    }),
                ]}
            />,
        );
        expect(screen.getByRole("link", { name: /deploying/ }).getAttribute("href")).toBe("/project-1/env-1/stacks/a");
        expect(screen.getByText(/^fastploy\.yaml ·\s+1 App$/)).toBeTruthy();
        expect(screen.getByText(/^fastploy\.yaml · acme\/shop ·\s+0 Apps$/)).toBeTruthy();
        expect(screen.getByText(/^fastploy\.yaml ·\s+2 Apps$/)).toBeTruthy();
        expect(screen.getByText("Deploying")).toBeTruthy();
        expect(screen.getByText("Deployed")).toBeTruthy();
        expect(screen.getByText("Invalid")).toBeTruthy();
        expect(screen.getByText("Draft")).toBeTruthy();
    });
});
