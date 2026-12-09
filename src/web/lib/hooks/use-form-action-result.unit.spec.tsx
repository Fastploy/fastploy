import { act, cleanup, renderHook } from "@testing-library/react";
import { useForm } from "react-hook-form";
import * as z from "zod";
import { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { useFormActionResult } from "./use-form-action-result";

const schema = z.object({ name: z.string() });
type Result = ServerActionResult<z.output<typeof schema>, unknown>;

describe("useFormActionResult", () => {
    afterEach(cleanup);

    it("maps server field errors and clears them on success without repeating callbacks on ordinary renders", () => {
        const onSuccess = vi.fn();
        const initial: { state: Result; onSuccess: () => void } = {
            state: new ServerActionResult("error", undefined, undefined, { name: ["Name is taken", "Choose another"] }),
            onSuccess,
        };
        const { result, rerender } = renderHook(
            ({ state, onSuccess }: typeof initial) => {
                const form = useForm({ defaultValues: { name: "test" } });
                useFormActionResult<typeof schema>(state, form, onSuccess);
                return form;
            },
            { initialProps: initial },
        );
        expect(result.current.getFieldState("name").error?.message).toBe("Name is taken, Choose another");
        const success: Result = new ServerActionResult("success");
        act(() => rerender({ state: success, onSuccess }));
        expect(result.current.getFieldState("name").error).toBeUndefined();
        expect(onSuccess).toHaveBeenCalledTimes(1);
        const nextCallback = vi.fn();
        act(() => rerender({ state: success, onSuccess: nextCallback }));
        expect(nextCallback).not.toHaveBeenCalled();
        act(() => rerender({ state: new ServerActionResult("success"), onSuccess: nextCallback }));
        expect(nextCallback).toHaveBeenCalledTimes(1);
    });
});
