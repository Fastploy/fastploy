import { act, cleanup, fireEvent, render as renderUi, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { SettingsFormGroup } from "@/web/components/custom/settings-form-group";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import ProtectionSettings from "./protection-settings";

const mocks = vi.hoisted(() => ({ success: vi.fn(), confirm: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success } }));
vi.mock("@/web/lib/states/zustand.states", async (importOriginal) => ({
    // The dialog host fastploy.yaml's save choice opens in stays real.
    ...(await importOriginal<typeof import("@/web/lib/states/zustand.states")>()),
    useConfirmDialog: Object.assign(
        (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
            selector({ openConfirmDialog: mocks.confirm }),
        { getState: () => ({ openConfirmDialog: mocks.confirm }) },
    ),
}));
let api = createTestApi();
const withApi = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
const bodiesTo = (contract: Contract) =>
    api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));
const saved = () => bodiesTo(appContracts.saveAppProtection);
const render = (ui: React.ReactElement) => renderUi(ui, { wrapper: withApi });

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppProtection, undefined);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const option = (name: string) => screen.getByRole("radio", { name });
const selected = (name: string) => (option(name) as HTMLInputElement).checked;
const pick = (name: string) => fireEvent.click(option(name));

it("shows the App's protection and saves another choice, which applies without a deploy", async () => {
    render(<ProtectionSettings app={createTestApp({ id: "app-1" })} readonly={false} />);
    expect(selected("Off")).toBe(true);
    expect(screen.getByText("Anyone with the domain can open it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    pick("Team");
    expect(screen.getByText("Only members who can see this App in Fastploy can open it.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));

    expect(saved()).toEqual([{ params: { appId: "app-1" }, body: { protection: "TEAM" } }]);
    expect(mocks.success).toHaveBeenCalledWith("Protection saved", { description: undefined, action: undefined });
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

it("lists the logins under Password, and goes back to the saved choice on discard", async () => {
    render(<ProtectionSettings app={createTestApp({ protection: "PASSWORD" })} readonly={false} />);
    expect(selected("Password")).toBe(true);
    expect(screen.getByText("No logins yet. Nobody gets in until you add one.")).toBeTruthy();
    pick("Off");
    expect(screen.queryByRole("button", { name: /Add login/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(selected("Password")).toBe(true);
    expect(screen.getByRole("button", { name: /Add login/ })).toBeTruthy();

    api.answer(appContracts.saveAppProtection, new ApiProblem(400, { detail: "No." }));
    pick("Team");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
    expect(mocks.success).not.toHaveBeenCalled();
    expect(screen.getByText("No.")).toBeTruthy();
});

it("locks the choice for viewers, and marks it for Apps whose protection fastploy.yaml sets", () => {
    render(<ProtectionSettings app={createTestApp({ protection: "TEAM" })} readonly={true} />);
    expect(option("Team").hasAttribute("disabled")).toBe(true);
    expect(screen.queryByLabelText("In fastploy.yaml")).toBeNull();
    cleanup();

    renderManaged(
        <ProtectionSettings app={createTestApp({ protection: "PASSWORD" })} readonly={false} />,
        ["protection"],
        { wrapper: withApi },
    );
    expect(option("Off").hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Add login/ })).toBeTruthy();
});

it("saves through the tab's one Save bar, and removing a login there saves nothing else", async () => {
    mocks.confirm.mockResolvedValue(false);
    const now = new Date(0);
    const alice = {
        id: "alice",
        appId: "app-1",
        username: "alice",
        passwordVariable: null,
        createdAt: now,
        updatedAt: now,
    };
    render(
        <SettingsFormGroup>
            <ProtectionSettings
                app={createTestApp({ id: "app-1", appBasicAuths: [alice] as never })}
                readonly={false}
            />
        </SettingsFormGroup>,
    );
    pick("Password");
    expect(screen.getByRole("status").textContent).toBe("1 unsaved change");

    // The Remove button sits inside the card's form; it must not submit it.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove alice" })));
    expect(mocks.confirm).toHaveBeenCalled();
    expect(saved()).toHaveLength(0);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(saved()).toEqual([{ params: { appId: "app-1" }, body: { protection: "PASSWORD" } }]);
    expect(mocks.success).toHaveBeenCalledWith("Protection saved", { description: undefined, action: undefined });
    expect(screen.queryByRole("status")).toBeNull();
});
