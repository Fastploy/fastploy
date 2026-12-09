import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import GeneralAppContainerConfig from "./app-container-config";
import PreDeployStep from "./pre-deploy-step";

const saveGeneralAppContainerConfig = vi.fn();
const savePreDeployStep = vi.fn();
let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppContainerConfig, settingRoute(saveGeneralAppContainerConfig));
    api.answer(appContracts.saveAppPreDeployStep, settingRoute(savePreDeployStep));
});

vi.mock("../deploy-now", () => ({ deployNowAction: () => undefined }));
beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

const app = createTestApp({
    containerCommand: "/bin/server",
    containerArgs: '["--serve"]',
    securityContextRunAsUser: 1000,
});
const renderCard = (ui: ReactElement) => render(ui, { wrapper: settingsWrapper(api) });

it("saves the start command and the Run as settings in one form, opening Run as when the App sets one", async () => {
    saveGeneralAppContainerConfig.mockResolvedValue({ status: "success" });
    renderCard(<GeneralAppContainerConfig app={app} readonly={false} />);
    expect(screen.getByRole("button", { name: "Run as (advanced)" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "node server.js" } });
    fireEvent.change(screen.getByLabelText("Group ID"), { target: { value: "2000" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveGeneralAppContainerConfig).toHaveBeenCalledWith(
            expect.objectContaining({
                containerCommand: "node server.js",
                containerArgs: [{ value: "--serve" }],
                securityContextRunAsUser: 1000,
                securityContextRunAsGroup: 2000,
            }),
            "demo-app",
        ),
    );
});

it("opens Stopping when the App has a stop signal and saves the time it has to stop", async () => {
    saveGeneralAppContainerConfig.mockResolvedValue({ status: "success" });
    renderCard(<GeneralAppContainerConfig app={createTestApp({ stopSignal: "SIGINT" })} readonly={false} />);
    expect(screen.getByRole("button", { name: "Stopping (advanced)" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("combobox").textContent).toBe("SIGINT");
    fireEvent.change(screen.getByLabelText("Time to stop"), { target: { value: "90" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveGeneralAppContainerConfig).toHaveBeenCalledWith(
            expect.objectContaining({ stopSignal: "SIGINT", stopGracePeriodSeconds: 90 }),
            "demo-app",
        ),
    );
});

it("shows the image's own stop signal for an App without one, folded away", () => {
    renderCard(<GeneralAppContainerConfig app={createTestApp()} readonly={false} />);
    const stopping = screen.getByRole("button", { name: "Stopping (advanced)" });
    expect(stopping.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(stopping);
    expect(screen.getByRole("combobox").textContent).toBe("Image default");
});

const openRunAs = () => fireEvent.click(screen.getByRole("button", { name: "Run as (advanced)" }));

it("shows Privileged only where the platform allows it, and lets a refused one be turned off", () => {
    const plain = createTestApp();
    const { unmount } = renderCard(<GeneralAppContainerConfig app={plain} readonly={false} />);
    expect(screen.getByRole("button", { name: "Run as (advanced)" }).getAttribute("aria-expanded")).toBe("false");
    openRunAs();
    expect(screen.getByLabelText("User ID")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Privileged" })).toBeNull();
    unmount();
    const allowed = renderCard(<GeneralAppContainerConfig app={plain} readonly={false} privilegedAllowed />);
    openRunAs();
    expect(screen.getByRole("switch", { name: "Privileged" })).toBeTruthy();
    expect(screen.getByText("Removes isolation from the Server and other Apps.")).toBeTruthy();
    allowed.unmount();
    renderCard(<GeneralAppContainerConfig app={createTestApp({ securityContextPrivileged: true })} readonly={false} />);
    expect(screen.getByRole("switch", { name: "Privileged" })).toBeTruthy();
    expect(screen.getByText("This platform doesn't run privileged Apps, so deploys fail. Turn it off.")).toBeTruthy();
});

it("marks the command fastploy.yaml sets and keeps it and the arguments editable", () => {
    renderManaged(<GeneralAppContainerConfig app={app} readonly={false} />, ["containerCommand"], {
        wrapper: settingsWrapper(api),
    });
    expect(screen.getByLabelText(/^Command/).hasAttribute("disabled")).toBe(false);
    expect(screen.getByLabelText("Argument 1").hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
});

it("saves the pre-deploy command", async () => {
    savePreDeployStep.mockResolvedValue({ status: "success" });
    renderCard(<PreDeployStep app={createTestApp()} readonly={false} />);
    expect(screen.getByPlaceholderText("npx prisma migrate deploy")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "yarn migrate" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savePreDeployStep).toHaveBeenCalledWith(
            { preDeployCommand: "yarn migrate", preDeployBackup: false },
            "demo-app",
        ),
    );
});
