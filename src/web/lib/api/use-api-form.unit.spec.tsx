vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { act, renderHook } from "@testing-library/react";
import { useForm } from "react-hook-form";
import * as z from "zod";
import { createTestApi } from "@/__tests__/api-test-client";
import { defineContract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { saveThrough, useApiForm } from "./use-api-form";

const saveName = defineContract({
    surface: "app",
    method: "POST",
    path: "/organization/name",
    summary: "Rename the Organization",
    body: z.object({ name: z.string() }),
    response: z.object({ name: z.string() }),
    access: { kind: "organization", role: "admin" },
});

let api: ReturnType<typeof createTestApi>;
beforeEach(() => {
    api = createTestApi();
});

function renderForm(onSuccess = vi.fn()) {
    return renderHook(
        () => {
            const form = useForm({ defaultValues: { name: "Acme" } });
            const save = useApiForm(saveName, { form, input: (values) => ({ body: values }), onSuccess });
            // Read in render, as a component does, so react-hook-form tracks it.
            return { form, save, dirty: form.formState.isDirty };
        },
        { wrapper: api.wrapper },
    );
}

describe("useApiForm", () => {
    it("puts a 422's field errors on the form's fields, and shows nothing else", async () => {
        api.answer(
            saveName,
            new ApiProblem(422, { detail: "Check the highlighted fields.", errors: { name: ["That name is taken."] } }),
        );
        const { result } = renderForm();
        act(() => result.current.form.setValue("name", "Initech", { shouldDirty: true }));
        await act(() => result.current.save.submit());
        expect(result.current.form.getFieldState("name").error?.message).toBe("That name is taken.");
        expect(result.current.save.problem).toBeUndefined();
        expect(result.current.dirty).toBe(true);
    });

    it("shows any other problem as one presentation, for an ErrorBlock or the summary above the submit button", async () => {
        api.answer(saveName, new ApiProblem(409, { detail: "Someone else renamed it first." }));
        const { result } = renderForm();
        await act(() => result.current.save.submit());
        expect(result.current.save.problem).toMatchObject({
            kind: "inline",
            summary: "Someone else renamed it first.",
        });
    });

    it("on success, makes the saved values what the form compares against, so it is no longer dirty", async () => {
        api.answer(saveName, ({ body }) => body);
        const onSuccess = vi.fn();
        const { result } = renderForm(onSuccess);
        act(() => result.current.form.setValue("name", "Initech", { shouldDirty: true }));
        expect(result.current.dirty).toBe(true);
        await act(() => result.current.save.submit());
        expect(result.current.dirty).toBe(false);
        expect(result.current.form.formState.defaultValues).toEqual({ name: "Initech" });
        expect(onSuccess).toHaveBeenCalledWith({ name: "Initech" }, { name: "Initech" });
        // Saving the same values again finds nothing changed: no "edited twice" state left behind.
        act(() => result.current.form.setValue("name", "Initech", { shouldDirty: true }));
        expect(result.current.dirty).toBe(false);
    });
});

describe("saveThrough", () => {
    it("answers a `ServerActionResult` from a form mutation, for components that take `save`", async () => {
        const saved = saveThrough({ mutateAsync: async (values: { name: string }) => values });
        expect(await saved(undefined, { name: "A" })).toMatchObject({ status: "success", data: { name: "A" } });
        const refused = saveThrough({
            mutateAsync: () => Promise.reject(new ApiProblem(422, { detail: "Check.", errors: { name: ["Taken."] } })),
        });
        expect(await refused(undefined, { name: "A" })).toMatchObject({
            status: "error",
            message: "Check.",
            errors: { name: ["Taken."] },
        });
        const broken = saveThrough({ mutateAsync: () => Promise.reject(new TypeError("Failed to fetch")) });
        expect(await broken(undefined, { name: "A" })).toMatchObject({
            status: "error",
            message: "Something failed on our side. Try again.",
        });
    });
});
