import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { EditProjectDialog } from "./edit-project-dialog";

vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));

let api: ReturnType<typeof createTestApi>;
let routing = createTestRouter();
const renderDialog = (dialog: ReactNode) => {
    routing = createTestRouter();
    return render(
        <routing.wrapper>
            <api.wrapper>{dialog}</api.wrapper>
        </routing.wrapper>,
    );
};
const saved = () => api.calls.filter(({ contract }) => contract === appContracts.saveProject).map(({ body }) => body);

beforeEach(() => {
    api = createTestApi();
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe("EditProjectDialog", () => {
    it("creates a Project on the chosen Compute from its own trigger, then opens it", async () => {
        const answers = [new ApiProblem(400, { detail: "Compute not found." }), { id: "project-1", created: true }];
        api.answer(appContracts.saveProject, () => answers.shift());
        renderDialog(<EditProjectDialog computeResources={[{ id: "compute-1", name: "Main" }]} />);
        fireEvent.click(screen.getByRole("button", { name: /Create Project/ }));
        expect(screen.getByRole("dialog", { name: "Create Project" })).toBeTruthy();
        const submit = screen.getAllByRole("button", { name: "Create Project" }).at(-1) as HTMLElement;
        expect(submit.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Shop" } });
        await act(async () => fireEvent.click(submit));
        expect(saved()).toEqual([{ projectName: "Shop", computeId: "compute-1" }]);
        expect(screen.getByRole("dialog")).toBeTruthy();
        await act(async () => fireEvent.click(submit));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/project-1" }));
    });

    it("cannot create a Project without Compute, and uses a custom trigger", () => {
        renderDialog(
            <EditProjectDialog>
                <button type="button">Add</button>
            </EditProjectDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Add" }));
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Shop" } });
        const form = screen.getByLabelText("Name").closest("form") as HTMLFormElement;
        fireEvent.submit(form);
        expect(saved()).toEqual([]);
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("renames an existing Project in controlled mode, staying on the page", async () => {
        api.answer(appContracts.saveProject, { id: "p1", created: false });
        const onOpenChange = vi.fn();
        renderDialog(<EditProjectDialog existingItem={{ id: "p1", name: "Shop" }} open onOpenChange={onOpenChange} />);
        expect(screen.getByRole("dialog", { name: "Rename Project" })).toBeTruthy();
        expect(screen.queryByText("Runs on")).toBeNull();
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Store" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
        await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
        expect(saved()).toEqual([{ projectName: "Store", projectId: "p1" }]);
        expect(routing.navigate).not.toHaveBeenCalled();
    });
});
