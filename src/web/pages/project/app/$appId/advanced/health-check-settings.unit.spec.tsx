import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { FoldedSettings } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { commandJson, hasCustomTiming } from "./health-check-form.utils";
import HealthCheckSettings from "./health-check-settings";

vi.mock("../deploy-now", () => ({ deployNowAction: () => undefined }));
let api = createTestApi();
const saves = () => api.calls.filter(({ contract }) => contract === appContracts.saveAppHealthCheck);
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppHealthCheck, undefined);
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

const wrapper = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
const renderCheck = (app: ReturnType<typeof createTestApp>) =>
    render(<HealthCheckSettings app={app} readonly={false} />, { wrapper });

it("shows a stored command as the line people type and saves it as words", async () => {
    renderCheck(createTestApp({ healthCheckCommand: '["pg_isready","-U","postgres"]' }));
    expect(screen.getByRole("tab", { name: "Command" }).getAttribute("data-state")).toBe("active");
    const command = screen.getByRole("textbox", { name: "Command" }) as HTMLInputElement;
    expect(command.value).toBe("pg_isready -U postgres");
    fireEvent.change(command, { target: { value: 'sh -c "test -f /ready"' } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saves()[0]?.body).toMatchObject({ probeType: "EXEC", execCommand: '["sh","-c","test -f /ready"]' }),
    );
    expect(saves()[0]?.params).toEqual({ appId: "demo-app" });
});

it("names an unclosed quote instead of saving", async () => {
    renderCheck(createTestApp({ healthCheckCommand: '["true"]' }));
    fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: 'sh -c "oops' } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Close the quotes in the command.")).toBeTruthy();
    expect(saves()).toHaveLength(0);
});

it("keeps timing among the rare settings until the App changes it, with plain labels", () => {
    const folded = (app: ReturnType<typeof createTestApp>) =>
        render(
            <FoldedSettings>
                <HealthCheckSettings app={app} readonly={false} />
            </FoldedSettings>,
            { wrapper },
        );
    const { unmount } = folded(createTestApp({ healthChechHttpGetPath: "/ready", healthCheckHttpPort: 8080 }));
    expect(screen.queryByLabelText("Every")).toBeNull();
    unmount();
    renderCheck(createTestApp({ healthChechHttpGetPath: "/ready", healthCheckHttpPort: 8080 }));
    for (const label of ["Every", "Timeout", "Retries", "Start period", "Every, while starting"])
        expect(screen.getByLabelText(label)).toBeTruthy();
    cleanup();
    folded(createTestApp({ healthChechHttpGetPath: "/ready", healthCheckPeriodSeconds: 30 }));
    expect(screen.getByLabelText("Every")).toBeTruthy();
    cleanup();
    // A start interval Compose set shows the timing too.
    folded(createTestApp({ healthChechHttpGetPath: "/ready", healthCheckStartIntervalSeconds: 2 }));
    expect((screen.getByLabelText("Every, while starting") as HTMLInputElement).value).toBe("2");
});

it("keeps the probe fastploy.yaml sets editable and marks it", () => {
    renderManaged(
        <HealthCheckSettings app={createTestApp({ healthChechHttpGetPath: "/ready" })} readonly={false} />,
        ["healthChechHttpGetPath"],
        { wrapper: api.wrapper },
    );
    expect(screen.getByRole("switch", { name: /^Check health/ }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByLabelText(/^Path/).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("tab", { name: "TCP" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(2);
});

it.each([
    ["pg_isready -U postgres", '["pg_isready","-U","postgres"]'],
    ['sh -c "a && b"', '["sh","-c","a && b"]'],
    ['sh -c "oops', 'sh -c "oops'],
    ["  ", "  "],
])("stores the command %s as %s", (text, stored) => {
    expect(commandJson(text)).toBe(stored);
});

it("knows default timing", () => {
    expect(hasCustomTiming(createTestApp())).toBe(false);
    expect(hasCustomTiming(createTestApp({ healthCheckStartPeriodSeconds: 10 }))).toBe(true);
});
