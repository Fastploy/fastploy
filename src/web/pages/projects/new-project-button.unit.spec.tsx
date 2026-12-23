import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { NewProjectButton } from "./new-project-button";

let api: ReturnType<typeof createTestApi>;

const ONE_COMPUTE = [{ id: "c1", name: "Main" }];

beforeEach(() => {
    // Radix Select, the Compute's choice, reads pointer capture and scrolls items into view, which jsdom lacks.
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.scrollIntoView = vi.fn();
    api = createTestApi();
    api.answer(appContracts.getMe, testMe());
    api.answer(appContracts.listProjectNames, { projects: [], computes: ONE_COMPUTE });
    api.answer(appContracts.createProject, ({ body }) => ({
        id: "p1",
        name: (body as { name: string }).name,
        environmentId: "e1",
    }));
});

afterEach(cleanup);

function renderButton(url = "/projects") {
    const routing = createTestRouter(url);
    render(
        <routing.wrapper>
            <api.wrapper>
                <NewProjectButton />
            </api.wrapper>
        </routing.wrapper>,
    );
    return routing;
}

const madeProjects = () => api.calls.filter(({ contract }) => contract === appContracts.createProject);

/** The button waits, disabled, until the Computes are read. */
async function openDialog() {
    const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "New Project" });
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
}

async function create(name: string) {
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
}

describe("NewProjectButton", () => {
    it("asks the Project's name first, creates it empty and opens its canvas", async () => {
        const routing = renderButton();
        await openDialog();
        expect(screen.getByRole("dialog", { name: "New Project" })).toBeTruthy();
        expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" }));
        // One Compute needs no choice.
        expect(screen.queryByRole("combobox", { name: "Runs on" })).toBeNull();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
        expect(await screen.findByText("Name the Project.")).toBeTruthy();
        expect(madeProjects()).toEqual([]);

        await create("Storefront");
        await waitFor(() => expect(routing.path()).toBe("/p1/e1"));
        expect(madeProjects()[0]?.body).toEqual({ name: "Storefront", computeId: "c1" });
    });

    it("reads the Computes again on a press after that read failed, then opens", async () => {
        api.answer(appContracts.listProjectNames, new ApiProblem(503, { title: "Unavailable" }));
        renderButton();
        await openDialog();
        await waitFor(() => expect(api.calls).toHaveLength(2));
        expect(screen.queryByRole("dialog")).toBeNull();
        api.answer(appContracts.listProjectNames, { projects: [], computes: ONE_COMPUTE });
        await openDialog();
        expect(await screen.findByRole("dialog", { name: "New Project" })).toBeTruthy();
    });

    it("asks which Compute the Project runs on while the Organization has several", async () => {
        api.answer(appContracts.listProjectNames, {
            projects: [],
            computes: [...ONE_COMPUTE, { id: "c2", name: "Edge" }],
        });
        renderButton();
        await openDialog();
        const runsOn = screen.getByRole("combobox", { name: "Runs on" });
        expect(runsOn.textContent).toBe("Main");
        fireEvent.click(runsOn);
        fireEvent.click(await screen.findByRole("option", { name: "Edge" }));
        await create("Edge apps");
        await waitFor(() => expect(madeProjects()[0]?.body).toEqual({ name: "Edge apps", computeId: "c2" }));
    });

    it("shows why the Project can't be created in the dialog", async () => {
        api.answer(
            appContracts.createProject,
            new ApiProblem(400, { detail: "Choose the Compute the Project runs on." }),
        );
        const routing = renderButton();
        await openDialog();
        await create("Shop");
        expect((await screen.findByRole("alert")).textContent).toContain("Choose the Compute the Project runs on.");
        expect(screen.getByRole("dialog", { name: "New Project" })).toBeTruthy();
        expect(routing.path()).toBe("/projects");
    });

    it.each([
        ["/projects?new=project", "/p1/e1"],
        ["/projects?new=file", "/p1/e1?new=file"],
        ["/projects?new=compose", "/p1/e1?import=compose"],
    ])("opens from %s and goes on to %s once the Project is named", async (url, next) => {
        const routing = renderButton(url);
        await screen.findByRole("dialog", { name: "New Project" });
        expect(madeProjects()).toEqual([]);
        await create("Shop");
        await waitFor(() => expect(routing.path()).toBe(next));
    });

    it("drops the link when the dialog is dismissed", async () => {
        const routing = renderButton("/projects?new=file&tab=x");
        const dialog = await screen.findByRole("dialog", { name: "New Project" });
        fireEvent.keyDown(dialog, { key: "Escape" });
        await waitFor(() => expect(routing.path()).toBe("/projects?tab=x"));
        expect(madeProjects()).toEqual([]);
    });
});
