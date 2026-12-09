import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import TrafficProtectionSettings from "./traffic-protection-settings";

const mocks = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success } }));
let api = createTestApi();
const withApi = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
const bodiesTo = (contract: Contract) =>
    api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));
const saved = () => bodiesTo(appContracts.saveAppTrafficProtection);

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppTrafficProtection, undefined);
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
    vi.clearAllMocks();
});

const option = (name: string) => screen.getByRole("radio", { name });
const pick = (name: string) => fireEvent.click(option(name));
const saveChanges = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
const addresses = () => screen.getByRole("textbox", { name: "Only these addresses can open this App" });

it("saves a preset rate limit, allowed addresses and security headers, which apply without a deploy", async () => {
    render(<TrafficProtectionSettings app={createTestApp({ id: "app-1" })} readonly={false} />, {
        wrapper: withApi,
    });
    expect((option("Off") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    pick("Strict");
    expect(screen.getByText(/5 requests a second per visitor, bursts of 50, 20 at once/)).toBeTruthy();
    fireEvent.change(addresses(), { target: { value: "203.0.113.7\n198.51.100.0/24, 2001:db8::/32\n" } });
    fireEvent.click(screen.getByRole("switch", { name: "Security headers" }));
    await saveChanges();

    expect(saved()[0]?.params).toEqual({ appId: "app-1" });
    expect(saved()[0]?.body).toEqual({
        rateLimit: "STRICT",
        rateLimitAverage: null,
        rateLimitPeriod: "SECOND",
        rateLimitBurst: null,
        rateLimitConcurrent: null,
        allowedAddresses: ["203.0.113.7", "198.51.100.0/24", "2001:db8::/32"],
        securityHeaders: true,
    });
    expect(mocks.success).toHaveBeenCalledWith("Traffic protection saved", {
        description: undefined,
        action: undefined,
    });
});

it("asks a custom limit for its rate, burst and cap, and shows what the save refused", async () => {
    api.answer(
        appContracts.saveAppTrafficProtection,
        new ApiProblem(422, {
            detail: "Fix the highlighted fields.",
            code: "validation",
            errors: { allowedAddresses: ["198.51.100.0/24 overlaps the Compute's own addresses."] },
        }),
    );
    render(<TrafficProtectionSettings app={createTestApp({ id: "app-1" })} readonly={false} />, {
        wrapper: withApi,
    });
    expect(screen.queryByRole("spinbutton", { name: "Requests" })).toBeNull();
    pick("Custom");
    fireEvent.change(screen.getByRole("spinbutton", { name: "Requests" }), { target: { value: "120" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Open requests" }), { target: { value: "4" } });
    // The API refuses what the form cannot tell; a malformed address never leaves the contract's schema.
    fireEvent.change(addresses(), { target: { value: "198.51.100.0/24" } });
    await saveChanges();

    expect(saved()[0]?.body).toEqual(
        expect.objectContaining({
            rateLimit: "CUSTOM",
            rateLimitAverage: 120,
            rateLimitBurst: null,
            rateLimitConcurrent: 4,
            allowedAddresses: ["198.51.100.0/24"],
        }),
    );
    expect(screen.getByText("198.51.100.0/24 overlaps the Compute's own addresses.")).toBeTruthy();
    expect(mocks.success).not.toHaveBeenCalled();
});

it("gives a database its allowed addresses alone, and locks everything for viewers", () => {
    render(
        <TrafficProtectionSettings
            app={createTestApp({ appType: "POSTGRES", allowedAddresses: ["203.0.113.7"] })}
            readonly={false}
        />,
        { wrapper: withApi },
    );
    expect(screen.getByText("Allowed addresses")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Strict" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Security headers" })).toBeNull();
    expect(
        (screen.getByRole("textbox", { name: "Only these addresses can connect" }) as HTMLTextAreaElement).value,
    ).toBe("203.0.113.7");
    expect(screen.getByText(/Apps on this Compute and its Servers can always connect/)).toBeTruthy();
    cleanup();

    render(<TrafficProtectionSettings app={createTestApp({ rateLimit: "NORMAL" })} readonly={true} />, {
        wrapper: withApi,
    });
    expect(option("Normal").hasAttribute("disabled")).toBe(true);
    expect(addresses().hasAttribute("disabled")).toBe(true);
});

it("marks the card for Apps whose traffic fastploy.yaml sets", () => {
    renderManaged(<TrafficProtectionSettings app={createTestApp()} readonly={false} />, ["allowedAddresses"], {
        wrapper: withApi,
    });
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
});
