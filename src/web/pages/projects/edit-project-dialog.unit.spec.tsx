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
const renamed = () =>
    api.calls.filter(({ contract }) => contract === appContracts.renameProject).map(({ body }) => body);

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
    it("renames a Project, staying on the page and open while the name is refused", async () => {
        const answers = [new ApiProblem(400, { detail: "A Project with this name already exists." }), { id: "p1" }];
        api.answer(appContracts.renameProject, () => answers.shift());
        const onOpenChange = vi.fn();
        renderDialog(<EditProjectDialog existingItem={{ id: "p1", name: "Shop" }} open onOpenChange={onOpenChange} />);
        expect(screen.getByRole("dialog", { name: "Rename Project" })).toBeTruthy();
        expect(screen.queryByText("Runs on")).toBeNull();
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Store" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
        expect(onOpenChange).not.toHaveBeenCalled();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
        await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
        expect(renamed()).toEqual([
            { projectId: "p1", name: "Store" },
            { projectId: "p1", name: "Store" },
        ]);
        expect(routing.navigate).not.toHaveBeenCalled();
    });

    it("renames nothing with an empty name, and closes on Cancel", () => {
        const onOpenChange = vi.fn();
        renderDialog(<EditProjectDialog existingItem={{ id: "p1", name: "Shop" }} open onOpenChange={onOpenChange} />);
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: " " } });
        fireEvent.submit(screen.getByLabelText("Name").closest("form") as HTMLFormElement);
        expect(renamed()).toEqual([]);
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(onOpenChange).toHaveBeenCalledWith(false);
    });
});
