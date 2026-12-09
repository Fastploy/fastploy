import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { createServerSetup, getServerInstall } = vi.hoisted(() => ({
    createServerSetup: vi.fn(),
    getServerInstall: vi.fn(),
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { computeContracts } from "@/shared/contracts/app/compute";
import { ResumeComputeConnectionDialog } from "./compute-dialogs";

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

let api = createTestApi();
let routing = createTestRouter();
function Wrapper({ children }: { children: ReactNode }) {
    return (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}
const renderDialog = () => {
    api = createTestApi();
    routing = createTestRouter();
    api.answer(computeContracts.createServerSetup, ({ params }) => createServerSetup(params.computeId));
    api.answer(computeContracts.getServerInstall, ({ params, body }) =>
        getServerInstall(params.computeId, (body as { setupCode: string }).setupCode),
    );
    return render(
        <ResumeComputeConnectionDialog computeId="compute-id" computeName="Test">
            <button type="button">Connect</button>
        </ResumeComputeConnectionDialog>,
        { wrapper: Wrapper },
    );
};
const setup = (code: string) => ({
    computeId: "compute-id",
    installerCommand: "curl https://agents.example.test/install.sh | sudo sh",
    setupCode: code,
});

it("opens with a new setup code each time, shown beside the command, never in it", async () => {
    createServerSetup.mockResolvedValueOnce(setup("FP-AAAA")).mockResolvedValueOnce(setup("FP-BBBB"));
    getServerInstall.mockResolvedValue({ steps: [], serverName: null });
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("FP-AAAA")).toBeTruthy();
    expect(screen.getByText("curl https://agents.example.test/install.sh | sudo sh")).toBeTruthy();
    expect(screen.getByRole("button", { name: /copy setup code/i })).toBeTruthy();
    expect(screen.getByText(/Paste the setup code when the installer asks for it/)).toBeTruthy();
    expect(screen.getByText("Waiting for the installer…")).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("FP-BBBB")).toBeTruthy();
    expect(createServerSetup).toHaveBeenCalledTimes(2);
    expect(createServerSetup).toHaveBeenCalledWith("compute-id");
});

it("opens the Compute once its first Server has installed", async () => {
    createServerSetup.mockResolvedValue(setup("FP-AAAA"));
    getServerInstall.mockResolvedValue({
        steps: [{ step: "installed", state: "SUCCEEDED", detail: null }],
        serverName: "home-vm-1",
    });
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("home-vm-1 is installed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New setup code" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Compute" }));
    expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/compute/compute-id" }));
});
