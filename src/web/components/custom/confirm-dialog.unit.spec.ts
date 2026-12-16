// @vitest-environment jsdom

import { act, render, waitFor } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { ConfirmDialog } from "./confirm-dialog";
import { confirmButtonVariant } from "./confirm-dialog.utils";

describe("ConfirmDialog", () => {
    afterEach(() => {
        act(() => {
            useConfirmDialog.setState({ data: null, isDialogOpen: false, resolvePromise: null });
        });
        vi.restoreAllMocks();
    });

    it("renders structured descriptions without invalid paragraph nesting", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const view = render(createElement(ConfirmDialog));

        act(() => {
            void useConfirmDialog.getState().openConfirmDialog({
                title: "Structured description",
                description: createElement(
                    Fragment,
                    null,
                    "Details",
                    createElement("div", null, createElement("strong", null, "Nested content")),
                ),
            });
        });

        const dialog = await waitFor(() => view.getByRole("dialog"));
        const descriptionId = dialog.getAttribute("aria-describedby");
        const description = descriptionId ? document.getElementById(descriptionId) : null;
        const messages = consoleError.mock.calls.flat().map(String).join("\n");

        expect(description?.tagName).toBe("DIV");
        expect(messages).not.toMatch(/cannot be a descendant|cannot contain/i);
    });

    it("colours removals red even when the caller does not mark them", () => {
        expect(confirmButtonVariant({ okButton: "Delete Volume" })).toBe("destructive-solid");
        expect(confirmButtonVariant({ okButton: "Detach Volume" })).toBe("destructive-solid");
        expect(confirmButtonVariant({ okButton: "Stop Apps", destructive: true })).toBe("destructive-solid");
        expect(confirmButtonVariant({ okButton: "Open settings" })).toBe("default");
        expect(confirmButtonVariant({})).toBe("default");
    });
});
