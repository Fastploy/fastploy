import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged as renderManagedUi } from "@/__tests__/managed-file-test.utils";
import type { Contract } from "@/shared/api/contract";
import { appContracts } from "@/shared/contracts/app";
import HealthCheckSettings from "./advanced/health-check-settings";
import GeneralAppContainerConfig from "./general/app-container-config";
import GeneralAppResourceLimits from "./general/app-resource-limits";

vi.mock("./general/use-resource-suggestions", () => ({ useResourceSuggestions: () => ({}) }));

let api = createTestApi();
const renderManaged = (ui: ReactElement, fields: string[]) => renderManagedUi(ui, fields, { wrapper: api.wrapper });
/** The bodies the App's settings were saved with through `contract`. */
const savedWith = (contract: Contract) =>
    api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));

beforeEach(() => {
    api = createTestApi();
    for (const contract of [
        appContracts.saveAppResourceLimits,
        appContracts.saveAppContainerConfig,
        appContracts.saveAppHealthCheck,
    ])
        api.answer(contract, undefined);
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

it("saves another resource field without asking about the ones fastploy.yaml sets, keeping their values", async () => {
    renderManaged(
        <GeneralAppResourceLimits app={createTestApp({ memoryLimit: 512, replicas: 2 })} readonly={false} />,
        ["memoryLimit", "replicas"],
    );
    expect(screen.getByLabelText("Memory cap").hasAttribute("disabled")).toBe(false);
    const reservation = screen.getByLabelText("Memory");
    expect(reservation.hasAttribute("disabled")).toBe(false);
    // The slider starts at "None"; its next mark is 256 MB.
    fireEvent.change(reservation, { target: { value: "1" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savedWith(appContracts.saveAppResourceLimits)).toEqual([
            {
                params: { appId: "demo-app" },
                body: expect.objectContaining({ memoryLimit: 512, replicas: 2, memoryReservation: 256 }),
            },
        ]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the start command fastploy.yaml sets editable, and Run as saves without asking", async () => {
    const app = createTestApp({ containerCommand: "/bin/server", containerArgs: '["--serve"]' });
    const fields = ["containerCommand", "containerArgs"];
    renderManaged(<GeneralAppContainerConfig app={app} readonly={false} />, fields);
    expect(screen.getByLabelText("Command").hasAttribute("disabled")).toBe(false);
    expect(screen.getByPlaceholderText("Argument 1").hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Remove argument 1" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Add argument" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Run as/ }));
    fireEvent.change(screen.getByLabelText("User ID"), { target: { value: "1001" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savedWith(appContracts.saveAppContainerConfig)).toEqual([
            {
                params: { appId: "demo-app" },
                body: expect.objectContaining({
                    containerCommand: "/bin/server",
                    containerArgs: [{ value: "--serve" }],
                    securityContextRunAsUser: 1001,
                }),
            },
        ]),
    );
});

it("keeps the health probe fastploy.yaml sets editable, and saves timing the file leaves alone without asking", async () => {
    renderManaged(
        <HealthCheckSettings
            app={createTestApp({ healthChechHttpGetPath: "/ready", healthCheckHttpPort: 8080 })}
            readonly={false}
        />,
        ["healthChechHttpGetPath", "healthCheckHttpPort"],
    );
    expect(screen.getByLabelText("Check health").hasAttribute("disabled")).toBe(false);
    expect(screen.getByLabelText("Path").hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("tab", { name: "TCP" }).hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Timing/ }));
    fireEvent.change(screen.getByLabelText("Every"), { target: { value: "30" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savedWith(appContracts.saveAppHealthCheck).map(({ body }) => body)).toEqual([
            expect.objectContaining({ enabled: true, path: "/ready", httpPort: 8080, periodSeconds: 30 }),
        ]),
    );
});

it("shows exec probes and preserves the command while saving startup delay", async () => {
    renderManaged(
        <HealthCheckSettings
            app={createTestApp({ healthCheckCommand: '["pg_isready","-U","postgres"]' })}
            readonly={false}
        />,
        ["healthCheckCommand"],
    );
    expect(screen.getByRole("tab", { name: "Command" }).getAttribute("data-state")).toBe("active");
    expect(screen.getByPlaceholderText("pg_isready -U postgres").hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Timing/ }));
    fireEvent.change(screen.getByLabelText("Start period"), { target: { value: "20" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savedWith(appContracts.saveAppHealthCheck).map(({ body }) => body)).toEqual([
            expect.objectContaining({
                enabled: true,
                probeType: "EXEC",
                execCommand: '["pg_isready","-U","postgres"]',
                startPeriodSeconds: 20,
            }),
        ]),
    );
});

it("retains edited HTTP headers across probe tab changes", async () => {
    renderManaged(
        <HealthCheckSettings
            app={createTestApp({ healthChechHttpGetPath: "/ready", healthCheckHttpPort: 8080 })}
            readonly={false}
        />,
        [],
    );
    fireEvent.click(screen.getByRole("button", { name: "Add header" }));
    fireEvent.change(screen.getByPlaceholderText("X-Custom-Header"), { target: { value: "X-Ready" } });
    fireEvent.change(screen.getByPlaceholderText("value"), { target: { value: "yes" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "TCP" }), { button: 0, ctrlKey: false });
    expect(screen.getByLabelText("Port")).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "HTTP" }), { button: 0, ctrlKey: false });
    expect(screen.getByDisplayValue("X-Ready")).toBeTruthy();
    expect(screen.getByDisplayValue("yes")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(savedWith(appContracts.saveAppHealthCheck).map(({ body }) => body)).toEqual([
            expect.objectContaining({ headers: [{ name: "X-Ready", value: "yes" }] }),
        ]),
    );
});

it("shows the list command fastploy.yaml sets in the Command field, editable and marked", () => {
    renderManaged(
        <GeneralAppContainerConfig
            app={createTestApp({ containerCommand: null, containerEntrypointJson: '["sh","-c","yarn worker"]' })}
            readonly={false}
        />,
        ["containerCommand", "containerEntrypointJson", "containerArgs"],
    );
    const command = screen.getByLabelText("Command") as HTMLInputElement;
    expect(command.value).toBe('sh -c "yarn worker"');
    expect(command.hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml").length).toBeGreaterThan(0);
});
