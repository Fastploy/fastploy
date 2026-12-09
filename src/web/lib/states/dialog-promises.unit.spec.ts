import { useConfirmDialog, useInputDialog } from "./zustand.states";

const question = { title: "Confirm", description: "Continue?" };

afterEach(() => {
    useConfirmDialog.getState().closeDialog(false);
    useInputDialog.getState().closeDialog();
});

it("resolves confirmation once and clears retained dialog data", async () => {
    const result = useConfirmDialog.getState().openConfirmDialog(question);
    useConfirmDialog.getState().closeDialog(true);
    await expect(result).resolves.toBe(true);
    expect(useConfirmDialog.getState()).toMatchObject({ data: null, isDialogOpen: false, resolvePromise: null });
    useConfirmDialog.getState().closeDialog(false);
    await expect(result).resolves.toBe(true);
});

it("cancels a displaced confirmation instead of leaving its caller pending", async () => {
    const first = useConfirmDialog.getState().openConfirmDialog(question);
    const second = useConfirmDialog.getState().openConfirmDialog({ ...question, title: "Second" });
    await expect(first).resolves.toBe(false);
    expect(useConfirmDialog.getState().data?.title).toBe("Second");
    useConfirmDialog.getState().closeDialog(true);
    await expect(second).resolves.toBe(true);
});

it("cancels a displaced input request and preserves the replacement result", async () => {
    const first = useInputDialog.getState().openInputDialog(question);
    const second = useInputDialog.getState().openInputDialog(question);
    await expect(first).resolves.toBeUndefined();
    useInputDialog.getState().closeDialog("answer");
    await expect(second).resolves.toBe("answer");
    expect(useInputDialog.getState()).toMatchObject({ data: null, isDialogOpen: false, resolvePromise: null });
});
