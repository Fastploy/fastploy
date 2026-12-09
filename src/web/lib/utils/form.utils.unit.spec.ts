import type { UseFormReturn } from "react-hook-form";
import * as z from "zod";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { FormUtils } from "@/web/lib/utils/form.utils";

describe("FormUtils", () => {
    const schema = z.object({ name: z.string(), email: z.string() });
    type FormValues = z.infer<typeof schema>;

    describe("mapValidationErrorsToForm", () => {
        it("should clear existing errors and set new errors from state", () => {
            const mockForm: Pick<UseFormReturn<FormValues>, "clearErrors" | "setError"> = {
                clearErrors: vi.fn(),
                setError: vi.fn(),
            };

            const state = {
                data: undefined,
                message: undefined,
                status: "error",
                errors: {
                    name: ["Name is required"],
                    email: ["Email is invalid"],
                },
            } as ServerActionResult<FormValues, unknown>;

            FormUtils.mapValidationErrorsToForm<typeof schema>(state, mockForm);

            expect(mockForm.clearErrors).toHaveBeenCalled();
            expect(mockForm.setError).toHaveBeenCalledWith("name", { type: "manual", message: "Name is required" });
            expect(mockForm.setError).toHaveBeenCalledWith("email", { type: "manual", message: "Email is invalid" });
        });

        it("should not set errors if state has no errors", () => {
            const mockForm: Pick<UseFormReturn<FormValues>, "clearErrors" | "setError"> = {
                clearErrors: vi.fn(),
                setError: vi.fn(),
            };

            const state = {
                data: undefined,
                message: undefined,
                status: "error",
                errors: {},
            } as ServerActionResult<FormValues, unknown>;

            FormUtils.mapValidationErrorsToForm<typeof schema>(state, mockForm);

            expect(mockForm.clearErrors).toHaveBeenCalled();
            expect(mockForm.setError).not.toHaveBeenCalled();
        });
    });
});
