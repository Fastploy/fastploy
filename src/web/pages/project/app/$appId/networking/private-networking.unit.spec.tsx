import { act, cleanup, fireEvent, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { referenceVariable } from "@/shared/utils/reference-variable.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import PrivateNetworking, { PrivateDomain } from "./private-networking";

vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromAction: (action: () => unknown) => action() } }));
vi.mock("../deploy-now", () => ({ deployNowAction: vi.fn() }));

let api = createTestApi();
/** The private domain's HelpHint needs a TooltipProvider, as in the app. */
const wrapper = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
const render = (ui: ReactElement) => renderUi(ui, { wrapper });
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.deleteAppPort, undefined);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const port = (id: string, number: number, protocol = "TCP") =>
    ({ id, appId: "app-1", port: number, protocol, createdAt: new Date(0), updatedAt: new Date(0) }) as never;

it("shows the private domain as svc-<id>, or the fastploy.yaml service name when the stack has one", () => {
    const app = createTestApp({ id: "app-1" });
    const { unmount } = render(<PrivateDomain app={app} />);
    expect(screen.getByText("Private domain")).toBeTruthy();
    expect(screen.getByText("svc-app-1")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy private domain" })).toBeTruthy();
    unmount();
    render(<PrivateDomain app={app} serviceName="api" />);
    expect(screen.getByText("api")).toBeTruthy();
    expect(screen.queryByText("svc-app-1")).toBeNull();
});

it("shows each port's reference variable other Apps use, never the internal name", () => {
    render(
        <PrivateNetworking
            app={createTestApp({ id: "app-1", name: "Web App", appPorts: [port("p1", 3000), port("p2", 53, "UDP")] })}
            readonly={false}
        />,
    );
    expect(screen.getByText(`${referenceVariable("web-app", "HOST")}:3000`)).toBeTruthy();
    expect(screen.getByText("UDP")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Copy reference variable" })).toHaveLength(2);
    expect(screen.queryByText(/svc-.*:3000/)).toBeNull();
});

it("deletes a port once confirmed in one sentence", async () => {
    const app = createTestApp({ appPorts: [port("p1", 3000)] });
    render(<PrivateNetworking app={app} readonly={false} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete port" })));
    expect(useConfirmDialog.getState().data).toMatchObject({
        title: "Delete port 3000?",
        description: "Other Apps can no longer reach it after the next deploy.",
    });
    await act(async () => useConfirmDialog.getState().closeDialog(true));
    expect(api.calls.map(({ contract, params }) => [contract, params])).toEqual([
        [appContracts.deleteAppPort, { appId: app.id, portId: "p1" }],
    ]);
});

it("says there are no ports, and keeps ports fastploy.yaml sets editable", () => {
    render(<PrivateNetworking app={createTestApp({ appPorts: [] })} readonly={false} />);
    expect(screen.getByText("No ports yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add port/ })).toBeTruthy();
    cleanup();
    renderManaged(
        <PrivateNetworking app={createTestApp({ appPorts: [port("p1", 3000)] })} readonly={false} />,
        ["appPorts"],
        { wrapper },
    );
    expect(screen.getByRole("button", { name: /Add port/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete port" })).toBeTruthy();
});
