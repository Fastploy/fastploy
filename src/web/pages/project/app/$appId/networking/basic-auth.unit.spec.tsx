import { act, cleanup, fireEvent, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";
import BasicAuth from "./basic-auth";

const mocks = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromAction: (action: () => unknown) => action() } }));
vi.mock("../deploy-now", () => ({ deployNowAction: vi.fn() }));

let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: api.wrapper });
const removals = () => api.calls.filter(({ contract }) => contract === appContracts.deleteAppBasicAuth);
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.deleteAppBasicAuth, undefined);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const now = new Date(0);
const login = (username: string, passwordVariable: string | null) => ({
    id: username,
    appId: "app-1",
    username,
    passwordVariable,
    createdAt: now,
    updatedAt: now,
});
const app = createTestApp({
    protection: "PASSWORD",
    appBasicAuths: [login("alice", null), login("preview", "PREVIEW_PASSWORD")] as never,
});

it("names the secret a password from fastploy.yaml comes from, and hides every other password", () => {
    render(<BasicAuth app={app} readonly={false} />);
    expect(screen.getByText("From PREVIEW_PASSWORD")).toBeTruthy();
    expect(screen.getByText("••••••••")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add login/ })).toBeTruthy();
});

it("removes a login only once confirmed", async () => {
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<BasicAuth app={app} readonly={false} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove alice" })));
    expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Remove alice?", okButton: "Remove login" }),
    );
    expect(removals()).toHaveLength(0);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove alice" })));
    expect(removals().map(({ params }) => params)).toEqual([{ appId: app.id, basicAuthId: "alice" }]);
});

it("says nobody gets in without a login, and offers no changes when read-only", () => {
    render(<BasicAuth app={createTestApp({ protection: "PASSWORD" })} readonly={false} />);
    expect(screen.getByText("No logins yet. Nobody gets in until you add one.")).toBeTruthy();
    cleanup();
    render(<BasicAuth app={app} readonly />);
    expect(screen.queryByRole("button", { name: /Add login/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove alice" })).toBeNull();
});
