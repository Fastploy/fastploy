import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import type { Contract } from "@/shared/api/contract";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import TrafficRules from "./traffic-rules";
import { ruleInForce, trafficRuleLabels } from "./traffic-rules.utils";

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("../deploy-now", () => ({ deployNowAction: () => ({ label: "Deploy now", onClick: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.toast, error: vi.fn() } }));
vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        onValueChange,
        options,
        disabled,
        triggerProps,
    }: {
        value: string;
        onValueChange: (value: string) => void;
        options: { value: string; label: string }[];
        disabled?: boolean;
        triggerProps?: { "aria-label"?: string };
    }) => (
        <select
            aria-label={triggerProps?.["aria-label"]}
            value={value}
            disabled={disabled}
            onChange={(event) => onValueChange(event.target.value)}
        >
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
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

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppTrafficRules, undefined);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const renderRules = (app: ReturnType<typeof createTestApp>, readonly = false) =>
    render(<TrafficRules app={app} readonly={readonly} />, { wrapper: withApi });
const rule = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;

it("offers the same four rules both ways, open by default and without a warning", () => {
    renderRules(createTestApp({ inboundTraffic: "ALLOW_ALL", outboundTraffic: "ALLOW_ALL" }));
    for (const direction of ["Inbound", "Outbound"]) {
        expect(rule(direction).value).toBe("ALLOW_ALL");
        expect([...rule(direction).options].map((option) => option.text)).toEqual([
            "Open",
            "This Environment",
            "Internet only",
            "Closed",
        ]);
    }
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

it("saves both rules for the App and says so", async () => {
    renderRules(createTestApp({ id: "app-1", inboundTraffic: "ALLOW_ALL", outboundTraffic: "ALLOW_ALL" }));
    fireEvent.change(rule("Inbound"), { target: { value: "ENVIRONMENT_ONLY" } });
    fireEvent.change(rule("Outbound"), { target: { value: "DENY_ALL" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
    await waitFor(() =>
        expect(bodiesTo(appContracts.saveAppTrafficRules)).toEqual([
            {
                params: { appId: "app-1" },
                body: { inboundTraffic: "ENVIRONMENT_ONLY", outboundTraffic: "DENY_ALL" },
            },
        ]),
    );
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Traffic rules saved", expect.anything()));
});

it("locks both rules for viewers", () => {
    renderRules(createTestApp(), true);
    expect(rule("Inbound").disabled).toBe(true);
    expect(rule("Outbound").disabled).toBe(true);
});

it("reads an unknown rule as closed", () => {
    expect(ruleInForce("ENVIRONMENT_ONLY")).toBe("ENVIRONMENT_ONLY");
    expect(ruleInForce("SOMETHING")).toBe("DENY_ALL");
    expect(trafficRuleLabels.ENVIRONMENT_ONLY).toBe("This Environment");
});
