import { toast } from "sonner";
import { ApiProblem } from "@/shared/api/problem";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { Toast } from "@/web/lib/utils/toast.utils";

vi.mock("sonner", () => ({
    toast: {
        promise: vi.fn(),
    },
}));

describe("Toast", () => {
    beforeEach(() => {
        vi.mocked(toast.promise).mockImplementation((promiseInput, options) => {
            const promise = typeof promiseInput === "function" ? promiseInput() : promiseInput;
            void promise
                .then(async (result) => {
                    if (typeof options?.success === "function") await options.success(result);
                })
                .catch(async (error: unknown) => {
                    if (typeof options?.error === "function") await options.error(error);
                });
            return { unwrap: () => promise };
        });
    });

    describe("fromAction", () => {
        it("should resolve with success message when action is successful", async () => {
            const action = vi
                .fn()
                .mockResolvedValue({ status: "success", message: "Success" } as ServerActionResult<unknown, unknown>);
            const defaultSuccessMessage = "Done";
            const result = await Toast.fromAction(action, defaultSuccessMessage);

            expect(result).toEqual({ status: "success", message: "Success" });
            expect(toast.promise).toHaveBeenCalled();
        });

        it("returns expected action errors after displaying them", async () => {
            const action = vi
                .fn()
                .mockResolvedValue({ status: "error", message: "Failure" } as ServerActionResult<unknown, unknown>);
            await expect(Toast.fromAction(action)).resolves.toEqual({ status: "error", message: "Failure" });
            expect(toast.promise).toHaveBeenCalled();
        });

        it("returns a reported error result when the request fails", async () => {
            const action = vi.fn().mockRejectedValue(new Error("Some error"));
            await expect(Toast.fromAction(action)).resolves.toMatchObject({
                status: "error",
                message: "Could not complete the request. Try again.",
            });
            expect(toast.promise).toHaveBeenCalled();
        });

        it("should use default success message when action is successful and no message is provided", async () => {
            const action = vi.fn().mockResolvedValue({ status: "success" } as ServerActionResult<unknown, unknown>);
            const defaultSuccessMessage = "Done";
            const result = await Toast.fromAction(action, defaultSuccessMessage);

            expect(result).toEqual({ status: "success" });
            expect(toast.promise).toHaveBeenCalled();
        });

        it("offers Undo, or an action built from the result, on the success toast", async () => {
            const success = vi.fn().mockResolvedValue({ status: "success", data: "stack-1" });
            const undo = vi.fn();
            let shown: unknown;
            vi.mocked(toast.promise).mockImplementation((promiseInput, options) => {
                const promise = typeof promiseInput === "function" ? promiseInput() : promiseInput;
                void promise.then((result) => {
                    if (typeof options?.success === "function") shown = options.success(result);
                });
                return { unwrap: () => promise };
            });

            await Toast.fromAction(success, "Stopped", undefined, { undo });
            const withUndo = shown as { message: string; action: { label: string; onClick: () => void } };
            expect(withUndo.message).toBe("Stopped");
            expect(withUndo.action.label).toBe("Undo");
            withUndo.action.onClick();
            expect(undo).toHaveBeenCalledOnce();

            const next = { label: "Deploy", onClick: vi.fn() };
            const action = vi.fn().mockReturnValue(next);
            await Toast.fromAction(success, "Imported", undefined, { action });
            expect(action).toHaveBeenCalledWith({ status: "success", data: "stack-1" });
            expect(shown).toEqual({ message: "Imported", action: next });

            await Toast.fromAction(success, "Imported", undefined, { action: () => undefined });
            expect(shown).toEqual({ message: "Imported" });
        });
    });

    describe("fromMutation", () => {
        it("shows the success message, or the problem's own words, and answers the data or undefined", async () => {
            let shown: unknown;
            vi.mocked(toast.promise).mockImplementation((run, options) => {
                const promise = (typeof run === "function" ? run() : run) as Promise<unknown>;
                void promise.then(
                    (result) => {
                        shown = typeof options?.success === "function" ? options.success(result) : undefined;
                    },
                    (error: unknown) => {
                        shown = typeof options?.error === "function" ? options.error(error) : undefined;
                    },
                );
                return { unwrap: () => promise };
            });
            await expect(Toast.fromMutation(async () => ({ id: "p-1" }), "Project created")).resolves.toEqual({
                id: "p-1",
            });
            expect(shown).toEqual({ message: "Project created" });

            const conflict = new ApiProblem(409, { detail: "A Project with that name exists." });
            await expect(
                Toast.fromMutation(() => Promise.reject(conflict), "Project created"),
            ).resolves.toBeUndefined();
            expect(shown).toBe("A Project with that name exists.");
            await Toast.fromMutation(() => Promise.reject(new TypeError("Failed to fetch")));
            expect(shown).toBe("Something failed on our side. Try again.");
        });
    });
});
