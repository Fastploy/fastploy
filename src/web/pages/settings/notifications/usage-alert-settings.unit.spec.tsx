import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import { usageAlertRules } from "@/shared/model/usage-alert.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ save: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success } }));

import UsageAlertSettings from "./usage-alert-settings";

let api = createTestApi();
const wrapper = ({ children }: { children: React.ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);

describe("UsageAlertSettings", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.saveUsageAlertRules, ({ body }) => {
            mocks.save(body);
            return undefined;
        });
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
        vi.unstubAllGlobals();
    });

    it("shows each usage Alert with its switch, level and window", () => {
        render(<UsageAlertSettings rules={usageAlertRules([])} />, { wrapper });
        expect(screen.getAllByRole("switch")).toHaveLength(7);
        expect((screen.getByLabelText("Server CPU level") as HTMLInputElement).value).toBe("90");
        expect((screen.getByLabelText("Slow responses level") as HTMLInputElement).value).toBe("2");
        expect((screen.getByLabelText("Server disk minutes") as HTMLInputElement).value).toBe("5");
        expect(screen.getByRole("switch", { name: "Server CPU Alert" }).getAttribute("aria-checked")).toBe("true");
    });

    it("saves a changed level and a switched-off kind", async () => {
        render(<UsageAlertSettings rules={usageAlertRules([])} />, { wrapper });
        fireEvent.change(screen.getByLabelText("App memory level"), { target: { value: "75" } });
        fireEvent.click(screen.getByRole("switch", { name: "Slow responses Alert" }));
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));

        await waitFor(() => expect(mocks.save).toHaveBeenCalled());
        const { rules } = mocks.save.mock.lastCall?.[0] ?? {};
        expect(rules).toContainEqual({ kind: "APP_MEMORY_HIGH", enabled: true, threshold: 75, minutes: 5 });
        expect(rules).toContainEqual({ kind: "APP_SLOW_RESPONSES", enabled: false, threshold: 2, minutes: 10 });
        await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Usage Alerts saved"));
    });

    it("refuses an emptied field instead of saving zero", async () => {
        render(<UsageAlertSettings rules={usageAlertRules([])} />, { wrapper });
        fireEvent.change(screen.getByLabelText("Server CPU minutes"), { target: { value: "" } });
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));
        expect(await screen.findByText(/expected number/i)).toBeTruthy();
        expect(mocks.save).not.toHaveBeenCalled();
    });
});
