// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute } from "@/__tests__/app-settings-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";

const mocks = vi.hoisted(() => ({
    ensureKey: vi.fn(),
    regenerate: vi.fn(),
    confirm: vi.fn(),
    save: vi.fn(),
    deploy: vi.fn(),
    close: vi.fn(),
    saveEnv: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/states/dialog-context", () => ({ useDialogContext: () => ({ closeDialog: mocks.close }) }));
vi.mock("@/web/lib/utils/actions.utils", () => ({
    Actions: {
        // As the real one: the result's data, or a throw for a refusal.
        run: async (action: () => Promise<{ status: string; data?: unknown; message?: string }>) => {
            const result = await action();
            if (result.status !== "success") throw new Error(result.message);
            return result.data;
        },
        handle: (action: () => Promise<unknown>) => action().catch(() => undefined),
    },
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromAction: (action: () => Promise<unknown>) => action(),
        fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined),
    },
}));

import { useGitSshKey } from "./use-git-ssh-key";
import { useSourceSave } from "./use-source-save";
import { useWizardNavigation } from "./use-wizard-navigation";

type Result = { status: string; data?: unknown; message?: string } | undefined;
/** A success answers `data`, or `fallback` when the fake gave none, as the route would. */
const withData = (result: Result, fallback: unknown) =>
    result?.status === "success" ? { ...result, data: result.data ?? fallback } : result;

/** The routes answer as the fakes say, which take the request's params and body. */
let api = createTestApi();
let routing = createTestRouter();
const Providers = ({ children }: { children: ReactNode }) =>
    createElement(routing.wrapper, null, createElement(api.wrapper, null, children));
beforeEach(() => {
    vi.clearAllMocks();
    api = createTestApi();
    routing = createTestRouter("/project-1/env-1/app-1/settings");
    api.answer(
        appContracts.ensureAppGitSshKey,
        settingRoute(async (_body, appId) => ({
            status: "success",
            data: { publicKey: await mocks.ensureKey(appId) },
        })),
    );
    api.answer(
        appContracts.regenerateAppGitSshKey,
        settingRoute(async (_body, appId) => ({
            status: "success",
            data: { publicKey: await mocks.regenerate(appId) },
        })),
    );
    api.answer(
        appContracts.saveAppSource,
        settingRoute((body, appId) => mocks.save(null, body, appId)),
    );
    api.answer(
        appContracts.saveAppVariables,
        settingRoute(async (body, appId) => withData(await mocks.saveEnv(null, body, appId), body)),
    );
    api.answer(
        appContracts.deployApp,
        settingRoute(async (body, appId) => {
            const { forceBuild, deploymentId } = body as { forceBuild: boolean; deploymentId: string };
            return withData(await mocks.deploy(appId, forceBuild, deploymentId), { deploymentId });
        }),
    );
});
afterEach(cleanup);

describe("Source wizard workflows", () => {
    it("moves forward and back with one coherent history state", () => {
        const { result } = renderHook(() => useWizardNavigation());
        act(() => result.current.goBack());
        expect(result.current.step).toBe("source");
        act(() => {
            result.current.goTo("git-url");
            result.current.goTo("branch");
        });
        expect(result.current.history).toEqual(["source", "git-url"]);
        act(() => result.current.goBack());
        expect(result.current.step).toBe("git-url");
        expect(result.current.history).toEqual(["source"]);
    });

    it("ensures an SSH key after the URL is entered without repeating a completed lookup", async () => {
        const pending = Promise.withResolvers<string>();
        mocks.ensureKey.mockReturnValue(pending.promise);
        const { result, rerender } = renderHook(
            ({ url }) => useGitSshKey({ appId: "app-1", gitUrl: url, initialKey: undefined, active: true }),
            { initialProps: { url: "" }, wrapper: Providers },
        );
        expect(mocks.ensureKey).not.toHaveBeenCalled();
        rerender({ url: "git@example.com:team/api.git" });
        await waitFor(() => expect(result.current.isEnsuringKey).toBe(true));
        expect(result.current.publicKey).toBeUndefined();
        await act(async () => {
            pending.resolve("ssh-ed25519 public-key");
            await pending.promise;
        });
        await waitFor(() => expect(result.current.publicKey).toBe("ssh-ed25519 public-key"));
        expect(result.current.isEnsuringKey).toBe(false);
        expect(mocks.ensureKey).toHaveBeenCalledTimes(1);
    });

    it("waits for save before deployment and navigates only after both finish", async () => {
        const saved = Promise.withResolvers<ServerActionResult<unknown, unknown>>();
        const deployed = Promise.withResolvers<ServerActionResult<unknown, unknown>>();
        mocks.save.mockReturnValue(saved.promise);
        mocks.deploy.mockReturnValue(deployed.promise);
        const { result } = renderHook(
            () =>
                useSourceSave({
                    appId: "app-1",
                    source: { sourceType: "CONTAINER", buildMethod: "AUTOMATIC", containerImageSource: "nginx:stable" },
                }),
            { wrapper: Providers },
        );
        let saving: Promise<void> | undefined;
        act(() => {
            saving = result.current.save(true);
        });
        expect(result.current.pendingSaveAction).toBe("deploy");
        expect(mocks.deploy).not.toHaveBeenCalled();
        await act(async () => {
            saved.resolve({ status: "success" });
            await saved.promise;
        });
        await waitFor(() => expect(mocks.deploy).toHaveBeenCalledWith("app-1", true, expect.any(String)));
        expect(mocks.close).not.toHaveBeenCalled();
        await act(async () => {
            deployed.resolve({ status: "success" });
            await saving;
        });
        expect(mocks.close).toHaveBeenCalledWith(true);
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({
                href: expect.stringMatching(/^\/project-1\/env-1\/app-1\/deployments\?logs=[\w-]+$/),
            }),
        );
        expect(result.current.pendingSaveAction).toBeNull();
    });
});

it.each([false, true])("keeps the wizard open after a failed save with deploy=%s", async (deployAfterSave) => {
    mocks.save.mockResolvedValueOnce({ status: "error", message: "Source rejected" });
    const { result } = renderHook(
        () =>
            useSourceSave({
                appId: "app-1",
                source: { sourceType: "CONTAINER", buildMethod: "AUTOMATIC", containerImageSource: "nginx:stable" },
            }),
        { wrapper: Providers },
    );
    await act(() => result.current.save(deployAfterSave));
    expect(mocks.deploy).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(routing.navigate).not.toHaveBeenCalled();
    expect(result.current.pendingSaveAction).toBeNull();
});

it("keeps the wizard open after save succeeds but deployment fails", async () => {
    mocks.save.mockResolvedValueOnce({ status: "success" });
    mocks.deploy.mockResolvedValueOnce({ status: "error", message: "Deployment rejected" });
    const { result } = renderHook(
        () =>
            useSourceSave({
                appId: "app-1",
                source: { sourceType: "CONTAINER", buildMethod: "AUTOMATIC", containerImageSource: "nginx:stable" },
            }),
        { wrapper: Providers },
    );
    await act(() => result.current.save(true));
    expect(mocks.deploy).toHaveBeenCalledWith("app-1", true, expect.any(String));
    expect(mocks.close).not.toHaveBeenCalled();
    expect(routing.navigate).not.toHaveBeenCalled();
    expect(result.current.pendingSaveAction).toBeNull();
});

it("saves the wizard's variables between the source and the first deploy", async () => {
    const order: string[] = [];
    const step = (name: string) => async () => {
        order.push(name);
        return { status: "success" };
    };
    mocks.save.mockImplementationOnce(step("source"));
    mocks.saveEnv.mockImplementationOnce(step("variables"));
    mocks.deploy.mockImplementationOnce(step("deploy"));
    const { result } = renderHook(
        () =>
            useSourceSave({
                appId: "app-1",
                source: { sourceType: "CONTAINER", buildMethod: "AUTOMATIC", containerImageSource: "nginx:stable" },
                variables: { variables: "PORT=8080", revision: "r1" },
            }),
        { wrapper: Providers },
    );
    await act(() => result.current.save(true));
    expect(order).toEqual(["source", "variables", "deploy"]);
    expect(mocks.saveEnv).toHaveBeenCalledWith(null, { variables: "PORT=8080", revision: "r1" }, "app-1");
});
