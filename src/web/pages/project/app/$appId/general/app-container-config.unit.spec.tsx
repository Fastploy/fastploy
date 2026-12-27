import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { FoldedSettings, settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { getPostgresAppTemplate } from "@/shared/templates/databases/postgres.template";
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

const app = createTestApp({ startCommand: '/bin/server --serve "a b"', securityContextRunAsUser: 1000 });
const renderCard = (ui: ReactElement) => render(ui, { wrapper: settingsWrapper(api) });
const renderFolded = (ui: ReactElement) => renderCard(<FoldedSettings>{ui}</FoldedSettings>);

it("saves the start command as one line and the Run as settings in one form, showing Run as when the App sets one", async () => {
    saveGeneralAppContainerConfig.mockResolvedValue({ status: "success" });
    renderFolded(<GeneralAppContainerConfig app={app} readonly={false} />);
    expect((screen.getByLabelText("Start command") as HTMLInputElement).value).toBe('/bin/server --serve "a b"');
    expect(screen.queryByLabelText(/Argument/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Start command"), { target: { value: 'sh -c "node server.js"' } });
    fireEvent.change(screen.getByLabelText("Group ID"), { target: { value: "2000" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveGeneralAppContainerConfig).toHaveBeenCalledWith(
            expect.objectContaining({
                startCommand: 'sh -c "node server.js"',
                securityContextRunAsUser: 1000,
                securityContextRunAsGroup: 2000,
            }),
            "demo-app",
        ),
    );
});

it("keeps Entrypoint with the rare settings until it is set, and saves it beside the start command", async () => {
    saveGeneralAppContainerConfig.mockResolvedValue({ status: "success" });
    const { unmount } = renderFolded(<GeneralAppContainerConfig app={createTestApp()} readonly={false} />);
    expect(screen.queryByLabelText("Entrypoint")).toBeNull();
    unmount();
    renderFolded(
        <GeneralAppContainerConfig
            app={createTestApp({ entrypoint: "tini --", startCommand: "node server.js" })}
            readonly={false}
        />,
    );
    fireEvent.change(screen.getByLabelText("Entrypoint"), { target: { value: "/bin/entry" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveGeneralAppContainerConfig).toHaveBeenCalledWith(
            expect.objectContaining({ entrypoint: "/bin/entry", startCommand: "node server.js" }),
            "demo-app",
        ),
    );
});

it.each([
    ["an App", "APP", /run a script through a shell/],
    ["a database", "POSTGRES", /prepares the database's data first/],
] as const)("tells %s how its start command runs", async (_kind, appType, hint) => {
    renderCard(<GeneralAppContainerConfig app={createTestApp({ appType })} readonly={false} />);
    fireEvent.focus(screen.getAllByRole("button", { name: "More information" })[0]);
    expect((await screen.findAllByText(hint)).length).toBeGreaterThan(0);
});

it("offers an older PostgreSQL database the settings a new one gets, and saves them", async () => {
    saveGeneralAppContainerConfig.mockResolvedValue({ status: "success" });
    const current = getPostgresAppTemplate().appModel.startCommand ?? "";
    const older = current.replace("wal_keep_size=128MB", "wal_keep_size=1GB");
    renderCard(
        <GeneralAppContainerConfig
            app={createTestApp({ appType: "POSTGRES", startCommand: older })}
            readonly={false}
        />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use them" }));
    expect(screen.queryByRole("button", { name: "Use them" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveGeneralAppContainerConfig).toHaveBeenCalledWith(
            expect.objectContaining({ startCommand: current }),
            "demo-app",
        ),
    );
});

it("refuses a start command with an open quote", async () => {
    renderCard(<GeneralAppContainerConfig app={createTestApp()} readonly={false} />);
    fireEvent.change(screen.getByLabelText("Start command"), { target: { value: 'sh -c "npm start' } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Close every quote in the command, and escape a final backslash.")).toBeTruthy();
    expect(saveGeneralAppContainerConfig).not.toHaveBeenCalled();
});

it("shows Stopping when the App has a stop signal and saves the time it has to stop", async () => {
    saveGeneralAppContainerConfig.mockResolvedValue({ status: "success" });
    renderFolded(<GeneralAppContainerConfig app={createTestApp({ stopSignal: "SIGINT" })} readonly={false} />);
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

it("keeps Run as and Stopping out of sight for an App that sets neither, and shows the image's own signal", () => {
    const { unmount } = renderFolded(<GeneralAppContainerConfig app={createTestApp()} readonly={false} />);
    expect(screen.queryByLabelText("User ID")).toBeNull();
    expect(screen.queryByLabelText("Time to stop")).toBeNull();
    unmount();
    renderCard(<GeneralAppContainerConfig app={createTestApp()} readonly={false} />);
    expect(screen.getByRole("combobox").textContent).toBe("Image default");
});

it("shows Privileged only where the platform allows it, and lets a refused one be turned off", () => {
    const plain = createTestApp();
    const { unmount } = renderCard(<GeneralAppContainerConfig app={plain} readonly={false} />);
    expect(screen.getByLabelText("User ID")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Privileged" })).toBeNull();
    unmount();
    const allowed = renderCard(<GeneralAppContainerConfig app={plain} readonly={false} privilegedAllowed />);
    expect(screen.getByRole("switch", { name: "Privileged" })).toBeTruthy();
    expect(screen.getByText("Removes isolation from the Server and other Apps.")).toBeTruthy();
    allowed.unmount();
    renderFolded(
        <GeneralAppContainerConfig app={createTestApp({ securityContextPrivileged: true })} readonly={false} />,
    );
    expect(screen.getByRole("switch", { name: "Privileged" })).toBeTruthy();
    expect(screen.getByText("This platform doesn't run privileged Apps, so deploys fail. Turn it off.")).toBeTruthy();
});

it("marks the start command fastploy.yaml sets and keeps it editable", () => {
    renderManaged(<GeneralAppContainerConfig app={app} readonly={false} />, ["startCommand"], {
        wrapper: settingsWrapper(api),
    });
    expect(screen.getByLabelText(/^Start command/).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
});

it("saves the pre-deploy command", async () => {
    savePreDeployStep.mockResolvedValue({ status: "success" });
    renderCard(<PreDeployStep app={createTestApp()} readonly={false} />);
    expect(screen.getByPlaceholderText("npx prisma migrate deploy")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Pre-deploy command"), { target: { value: "yarn migrate" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savePreDeployStep).toHaveBeenCalledWith(
            { preDeployCommand: "yarn migrate", preDeployBackup: false },
            "demo-app",
        ),
    );
});
