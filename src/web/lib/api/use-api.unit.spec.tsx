const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

import { act, renderHook, screen, waitFor } from "@testing-library/react";
import * as z from "zod";
import { createTestApi } from "@/__tests__/api-test-client";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { encodeCursor, page, pageQuery } from "@/shared/api/paging";
import { ApiProblem } from "@/shared/api/problem";
import { useApiInfiniteQuery, useApiMutation, useApiQuery } from "./use-api";

const getApp = defineContract({
    surface: "app",
    method: "GET",
    path: "/apps/:appId",
    summary: "An App",
    params: z.object({ appId: z.string() }),
    response: z.object({ id: z.string(), name: z.string(), createdAt: z.date() }),
    access: { kind: "resource", resource: "app", param: "appId", level: "read" },
});
const rename = defineContract({
    surface: "app",
    method: "POST",
    path: "/apps/:appId/name",
    summary: "Rename an App",
    params: z.object({ appId: z.string() }),
    body: z.object({ name: z.string().min(1) }),
    response: z.object({ name: z.string() }),
    access: { kind: "resource", resource: "app", param: "appId", level: "write" },
    invalidates: (input) => [keys.prefix(getApp, { appId: input.params?.appId })],
});
const deployments = defineContract({
    surface: "app",
    method: "GET",
    path: "/apps/:appId/deployments",
    summary: "An App's Deployments",
    params: z.object({ appId: z.string() }),
    query: pageQuery({ status: z.enum(["RUNNING", "FAILED"]).optional() }),
    response: page(z.object({ id: z.string() })),
    access: { kind: "resource", resource: "app", param: "appId", level: "read" },
});

const web = { params: { appId: "app-web" } };
let api: ReturnType<typeof createTestApi>;
beforeEach(() => {
    mocks.toastError.mockReset();
    api = createTestApi();
});

describe("useApiQuery", () => {
    it("reads through the typed client under the contract's key, with dates revived", async () => {
        api.answer(getApp, { id: "app-web", name: "Web", createdAt: new Date("2026-11-24T08:00:00.000Z") });
        const { result } = renderHook(() => useApiQuery(getApp, web), { wrapper: api.wrapper });
        await waitFor(() => expect(result.current.isSuccess).toBe(true));
        expect(result.current.data?.createdAt).toEqual(new Date("2026-11-24T08:00:00.000Z"));
        expect(api.queryClient.getQueryData(["app", "apps", "app-web", {}])).toEqual(result.current.data);
    });

    it("keeps a fixture from drifting from the API: one its response refuses fails the read", async () => {
        api.answer(getApp, { id: "app-web" });
        const { result } = renderHook(() => useApiQuery(getApp, web), { wrapper: api.wrapper });
        await waitFor(() => expect(result.current.isError).toBe(true));
        expect(String(result.current.error)).toContain("does not match its response");
    });
});

describe("useApiMutation", () => {
    it("invalidates what its contract names, refreshes the server components and announces the change", async () => {
        api.answer(getApp, { id: "app-web", name: "Web", createdAt: new Date() });
        api.answer(rename, ({ body }) => body);
        const { result } = renderHook(
            () => ({
                app: useApiQuery(getApp, web),
                rename: useApiMutation(rename, { announce: (data) => `Renamed to ${data.name}` }),
            }),
            { wrapper: api.wrapper },
        );
        await waitFor(() => expect(result.current.app.isSuccess).toBe(true));
        const invalidateQueries = api.queryClient.invalidateQueries.bind(api.queryClient);
        // A summary's read never ends here: the change still finishes, as it waits only on what its contract names.
        const invalidate = vi
            .spyOn(api.queryClient, "invalidateQueries")
            .mockImplementation((filters) =>
                filters?.queryKey?.[1] === "apps" ? invalidateQueries(filters) : new Promise<void>(() => undefined),
            );

        let saved: { name: string } | undefined;
        await act(async () => {
            saved = await result.current.rename.mutateAsync({ ...web, body: { name: "Shop" } });
        });
        expect(saved).toEqual({ name: "Shop" });
        expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
            // The Overview and the Domains page sum up every App, so a page opened within 30 s shows the change.
            { queryKey: ["app", "overview"] },
            { queryKey: ["app", "domains"] },
            { queryKey: ["app", "apps", "app-web"] },
        ]);
        await waitFor(() => expect(screen.getByTestId("live-polite").textContent).toBe("Renamed to Shop"));
    });

    it("shows a failed change's problem, or leaves it to the caller", async () => {
        api.answer(rename, new ApiProblem(409, { detail: "A Deployment is running.", code: "conflict" }));
        const { result } = renderHook(
            () => ({ toasting: useApiMutation(rename), quiet: useApiMutation(rename, { problems: "caller" }) }),
            { wrapper: api.wrapper },
        );
        await act(async () => {
            await result.current.toasting.mutateAsync({ ...web, body: { name: "Shop" } }).catch(() => undefined);
        });
        expect(mocks.toastError).toHaveBeenCalledWith("A Deployment is running.", { description: undefined });
        await act(async () => {
            await expect(result.current.quiet.mutateAsync({ ...web, body: { name: "Shop" } })).rejects.toBeInstanceOf(
                ApiProblem,
            );
        });
        expect(mocks.toastError).toHaveBeenCalledOnce();
    });

    it("refuses to send a body its contract would refuse", async () => {
        api.answer(rename, { name: "x" });
        const { result } = renderHook(() => useApiMutation(rename, { problems: "caller" }), { wrapper: api.wrapper });
        await act(async () => {
            await expect(result.current.mutateAsync({ ...web, body: { name: "" } })).rejects.toThrow();
        });
    });
});

describe("useApiInfiniteQuery", () => {
    it("pages forward with each page's cursor, keeping the filters", async () => {
        const second = encodeCursor({ createdAt: new Date("2026-11-24T08:00:00.000Z"), id: "d-2" });
        api.answer(deployments, ({ query }) =>
            query.cursor
                ? { items: [{ id: "d-3" }], nextCursor: null }
                : { items: [{ id: "d-1" }, { id: "d-2" }], nextCursor: second },
        );
        const { result } = renderHook(() => useApiInfiniteQuery(deployments, { ...web, query: { status: "FAILED" } }), {
            wrapper: api.wrapper,
        });
        await waitFor(() => expect(result.current.isSuccess).toBe(true));
        expect(result.current.hasNextPage).toBe(true);
        await act(async () => {
            await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
        expect(result.current.data?.pages.flatMap(({ items }) => items.map(({ id }) => id))).toEqual([
            "d-1",
            "d-2",
            "d-3",
        ]);
        expect(result.current.hasNextPage).toBe(false);
        expect(api.calls.map(({ query }) => query)).toEqual([
            { status: "FAILED" },
            { status: "FAILED", cursor: second },
        ]);
    });
});
