import { act, cleanup, fireEvent, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import StackDrift from "./stack-drift";
import { createTestStack } from "./stack-test.fixture";

const mocks = vi.hoisted(() => ({ propose: vi.fn(), toast: vi.fn() }));
vi.mock("./file-proposal-toast", () => ({ toastFileProposal: mocks.toast }));

/** The pull request route's fake, which answers the proposal `mocks.propose` gives. */
const render = (ui: ReactElement) => {
    const api = createTestApi();
    api.answer(appContracts.proposeDriftToFile, async ({ params }) => (await mocks.propose(params.stackId)).data);
    const routing = createTestRouter();
    return renderUi(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>{children}</api.wrapper>
            </routing.wrapper>
        ),
    });
};

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const drifted = () => {
    const stack = createTestStack();
    const [web, db] = stack.members;
    return createTestStack({
        members: [
            {
                ...web,
                overriddenFields: ["replicas", "env.MODE", "extensions.vector"],
                overrides: [
                    { key: "replicas", dashboard: "2", file: "1" },
                    { key: "env.MODE" },
                    { key: "extensions.vector" },
                ],
            },
            db,
        ],
    });
};

it("lists the settings saved in the dashboard and writes them all to fastploy.yaml in one pull request", async () => {
    const proposal = {
        status: "success",
        data: { kind: "pull-request", url: "https://github.com/a/b/pull/3", number: 3 },
    };
    mocks.propose.mockResolvedValue(proposal);
    render(<StackDrift stack={drifted()} canWrite />);
    expect(screen.getByText("Changed in the dashboard")).toBeTruthy();
    // Each with the dashboard's value and the file's; a variable shows no value.
    expect(screen.getByText("replicas: 2 in the dashboard, 1 in fastploy.yaml")).toBeTruthy();
    expect(screen.getByText("MODE: differs from fastploy.yaml")).toBeTruthy();
    expect(screen.getByText("vector extension: differs from fastploy.yaml")).toBeTruthy();

    expect(screen.getByRole("link", { name: /web/ }).getAttribute("href")).toBe("/project-1/env-1/app-web/settings");
    expect(screen.queryByText("db")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Write to fastploy.yaml" })));
    expect(mocks.propose).toHaveBeenCalledWith("stack-1");
    expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ status: "success", data: proposal.data }),
        "Merging it writes these settings to fastploy.yaml.",
    );
});

it("shows readers what differs without the write action, and nothing when nothing differs", () => {
    const { container } = render(<StackDrift stack={createTestStack()} canWrite />);
    expect(container.textContent).toBe("");
    cleanup();
    render(<StackDrift stack={drifted()} canWrite={false} />);
    expect(screen.getByText("Changed in the dashboard")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Write to fastploy.yaml" })).toBeNull();
});
