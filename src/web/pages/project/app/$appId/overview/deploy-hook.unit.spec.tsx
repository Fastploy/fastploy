import { render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import DeployHookInfo from "./deploy-hook";
import { maskedDeployHookUrl } from "./deploy-hook.utils";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromMutation: (run: () => unknown, message: string) => {
            toast(message);
            return run();
        },
    },
}));
let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const replacements = () => api.calls.filter(({ contract }) => contract === appContracts.replaceDeployHook);
const renderDeployHook = (sourceType: string, role = RolePermissionEnum.READ, hasDeployHook = true) =>
    render(<DeployHookInfo app={createTestApp({ sourceType })} hasDeployHook={hasDeployHook} role={role} />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        ),
    });

it.each([
    ["CONTAINER", 1],
    ["GITHUB", 0],
] as const)("says a URL exists without showing it, and the tag hint only for %s images", (sourceType, hints) => {
    renderDeployHook(sourceType);
    expect(screen.queryAllByRole("button", { name: "More information" })).toHaveLength(hints);
    expect(screen.getByText("Anyone with this URL can deploy. Keep it secret.")).toBeTruthy();
    expect(screen.getByText("This App has a Deploy hook. Its URL was shown once, when it was made.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe("/docs/deploy-hooks");
    expect(screen.queryByRole("textbox", { name: "Deploy hook URL" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
});

it("masks only the secret ID", () => {
    expect(maskedDeployHookUrl("https://dev.fastploy.com/api/v1/deploy-hook?id=hook-1")).toBe(
        "https://dev.fastploy.com/api/v1/deploy-hook?id=••••••••",
    );
});

it("shows a new URL once, masked, with a copy button", async () => {
    api.answer(appContracts.replaceDeployHook, { deployHookId: "hook-1" });
    renderDeployHook("GITHUB", RolePermissionEnum.READWRITE, false);
    fireEvent.click(screen.getByRole("button", { name: "Create URL" }));
    await waitFor(() => expect(screen.getByText("Copy it now. You won't see it again.")).toBeTruthy());
    expect(toast).toHaveBeenCalledWith("Deploy hook created");
    expect(screen.getByDisplayValue(/\/api\/v1\/deploy-hook\?id=••••••••$/)).toBeTruthy();
    expect(screen.queryByDisplayValue(/hook-1/)).toBeNull();
    expect(screen.getByRole("button", { name: "Copy Deploy hook URL" })).toBeTruthy();
});

it("regenerates the URL once confirmed", async () => {
    api.answer(appContracts.replaceDeployHook, { deployHookId: "hook-2" });
    renderDeployHook("GITHUB", RolePermissionEnum.READWRITE);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    await waitFor(() => expect(useConfirmDialog.getState().data?.title).toBe("Regenerate Deploy hook?"));
    useConfirmDialog.getState().closeDialog(true);
    await waitFor(() => expect(replacements()[0]?.params).toEqual({ appId: "demo-app" }));
    expect(toast).toHaveBeenCalledWith("Deploy hook regenerated");
    await waitFor(() => expect(screen.getByText("Copy it now. You won't see it again.")).toBeTruthy());
});
