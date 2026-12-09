import { cleanup, fireEvent, render as renderPlain, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import type { TrafficBlockingView } from "@/shared/model/traffic-blocking.model";

const mocks = vi.hoisted(() => ({ fromMutation: vi.fn(), confirm: vi.fn() }));
vi.mock("@/web/components/custom/lazy-world-map", async () => import("@/web/components/custom/world-map"));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
}));

import BlockedActivity from "./blocked-activity";
import { activityStep } from "./blocked-activity.utils";
import BlockedAddresses from "./blocked-addresses";
import CloudflareOnly from "./cloudflare-only";
import CountryBlocking from "./country-blocking";
import { callsTo, renderWithApi } from "./security-test.utils";

let api: ReturnType<typeof renderWithApi>["api"];
/** A blocking section, with every change accepted. */
function render(ui: ReactElement) {
    const rendered = renderWithApi(ui, (test) => {
        test.answer(securityContracts.saveBlockedCountries, undefined);
        test.answer(securityContracts.saveCloudflareOnly, undefined);
        test.answer(securityContracts.addBlockedAddress, undefined);
        test.answer(securityContracts.removeBlockedAddress, undefined);
    });
    api = rendered.api;
    return rendered;
}
const sent = (contract: unknown) => callsTo(api, contract).map(({ params, body }) => ({ params, body }));

const view = (overrides: Partial<TrafficBlockingView> = {}): TrafficBlockingView => ({
    lockdownOff: false,
    countries: ["DE"],
    addresses: [],
    cloudflareOnly: false,
    cloudflareOnlyImpact: { generatedDomains: [], unproxiedHostnames: [], environmentPreviews: 0 },
    countryDataMonth: "2026-10",
    outdatedServers: [],
    activity: { days: 30, countries: [], addressPackets: 0 },
    viewer: { address: null, country: null, addressBlocked: false },
    ...overrides,
});

beforeEach(() => {
    mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe("CountryBlocking", () => {
    it("blocks countries found by name, from the map and by region, then saves them", async () => {
        const { container } = render(<CountryBlocking computeId="compute-1" view={view()} />);
        expect(screen.getByText("1 country blocked")).toBeTruthy();
        expect(screen.queryByText("Unsaved changes")).toBeNull();

        fireEvent.change(screen.getByLabelText("Find a country"), { target: { value: "fran" } });
        fireEvent.click(await screen.findByLabelText("France"));
        fireEvent.click(required(container.querySelector('[data-country="US"]')));
        expect(screen.getByText("3 countries blocked")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Unblock Germany" }));
        expect(screen.getByText("Unsaved changes")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Save countries" }));
        await waitFor(() =>
            expect(sent(securityContracts.saveBlockedCountries)).toEqual([
                { params: { computeId: "compute-1" }, body: { countries: ["FR", "US"] } },
            ]),
        );

        fireEvent.click(screen.getByRole("button", { name: "Oceania" }));
        expect(screen.getByRole("button", { name: "Oceania" }).getAttribute("aria-pressed")).toBe("true");
        fireEvent.click(screen.getByRole("button", { name: "Oceania" }));
        fireEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(screen.getByText("No country is blocked")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        expect(screen.getByRole("button", { name: /more$/ })).toBeTruthy();
    });

    it("warns people who block their own country, and says when nothing is enforced", () => {
        render(
            <CountryBlocking
                computeId="compute-1"
                view={view({
                    lockdownOff: true,
                    outdatedServers: ["test-bed-2"],
                    viewer: { address: null, country: "DE", addressBlocked: false },
                })}
            />,
        );
        expect(screen.getByText(/You appear to be in Germany/)).toBeTruthy();
        expect(screen.getByText(/Lockdown is off/)).toBeTruthy();
        expect(screen.getByText(/Update the Server Agent on test-bed-2/)).toBeTruthy();
        expect(screen.getByRole("link", { name: "IP data by DB-IP" }).getAttribute("href")).toBe("https://db-ip.com");
    });

    it("shows a country's name and flag while hovering it on the map", () => {
        const { container } = render(<CountryBlocking computeId="compute-1" view={view()} />);
        fireEvent.pointerMove(required(container.querySelector('[data-country="DE"]')), { clientX: 10, clientY: 10 });
        expect(screen.getByText("Blocked")).toBeTruthy();
        fireEvent.pointerLeave(required(container.querySelector('[data-country="DE"]')?.closest("svg")));
        expect(screen.queryByText("Blocked")).toBeNull();
    });

    it("says when no country matches", () => {
        render(<CountryBlocking computeId="compute-1" view={view()} />);
        fireEvent.change(screen.getByLabelText("Find a country"), { target: { value: "atlantis" } });
        expect(screen.getByText("No country matches.")).toBeTruthy();
    });
});

describe("BlockedActivity", () => {
    it("explains an empty map", () => {
        renderPlain(<BlockedActivity view={view()} />);
        expect(screen.getByText("Nothing blocked yet")).toBeTruthy();
    });

    it("ranks countries, shades the map by count, and offers the numbers as a table", () => {
        const { container } = render(
            <BlockedActivity
                view={view({
                    activity: {
                        days: 30,
                        countries: [
                            { country: "US", packets: 4000 },
                            { country: "CN", packets: 40 },
                        ],
                        addressPackets: 12,
                    },
                })}
            />,
        );
        expect(screen.getByText("4,052")).toBeTruthy();
        const ranked = screen.getByRole("list", { name: "Most blocked countries" });
        expect(
            within(ranked)
                .getAllByRole("listitem")
                .map((item) => item.textContent),
        ).toEqual(["United States4,000", "China40", "Blocked addresses12"]);
        expect(container.querySelector('[data-country="US"]')?.getAttribute("class")).toContain("fill-info");
        expect(container.querySelector('[data-country="FR"]')?.getAttribute("class")).toContain("fill-surface-active");
        expect(screen.getByRole("table")).toBeTruthy();
    });

    it("steps counts on a square-root scale", () => {
        expect(activityStep(0, 100)).toBeUndefined();
        expect(activityStep(5, 0)).toBeUndefined();
        expect(activityStep(1, 100)).toBe("fill-info/20");
        expect(activityStep(30, 100)).toBe("fill-info/55");
        expect(activityStep(100, 100)).toBe("fill-info");
    });
});

describe("CloudflareOnly", () => {
    it("lists what stops answering before it turns on, and turns off without asking", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        const impact = {
            generatedDomains: ["a.acme.fastploy.app", "b", "c", "d", "e", "f"],
            unproxiedHostnames: ["api.example.com"],
            environmentPreviews: 2,
        };
        const { rerender } = render(
            <CloudflareOnly computeId="compute-1" view={view({ cloudflareOnlyImpact: impact })} />,
        );
        expect(screen.getByText("7 domains would stop answering.")).toBeTruthy();
        const toggle = screen.getByRole("switch", { name: "Only accept web traffic from Cloudflare" });
        fireEvent.click(toggle);
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(sent(securityContracts.saveCloudflareOnly)).toEqual([]);
        renderPlain(mocks.confirm.mock.calls[0][0].description);
        expect(screen.getByText(/a.acme.fastploy.app, b, c, d, e and 1 more/)).toBeTruthy();
        expect(screen.getByText(/2 Environment Previews/)).toBeTruthy();
        expect(screen.getByText(/api.example.com/)).toBeTruthy();

        fireEvent.click(toggle);
        await waitFor(() =>
            expect(sent(securityContracts.saveCloudflareOnly)).toEqual([
                { params: { computeId: "compute-1" }, body: { enabled: true, confirmed: true } },
            ]),
        );
        // The switch stays disabled until the save ends; wait for it, as a person would, before switching back.
        await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));

        rerender(<CloudflareOnly computeId="compute-1" view={view({ cloudflareOnly: true })} />);
        fireEvent.click(screen.getByRole("switch", { name: "Only accept web traffic from Cloudflare" }));
        await waitFor(() =>
            expect(sent(securityContracts.saveCloudflareOnly).at(-1)?.body).toEqual({
                enabled: false,
                confirmed: true,
            }),
        );
        expect(mocks.confirm).toHaveBeenCalledTimes(2);
    });
});

describe("BlockedAddresses", () => {
    it("lists blocks, warns about the viewer's own address and unblocks", async () => {
        render(
            <BlockedAddresses
                computeId="compute-1"
                view={view({
                    addresses: [
                        {
                            id: "a-1",
                            address: "198.51.100.0/24",
                            note: "Scanner",
                            expiresAt: null,
                        },
                        {
                            id: "a-2",
                            address: "203.0.113.7",
                            note: "",
                            expiresAt: "2026-10-24T10:00:00.000Z",
                        },
                    ],
                    viewer: { address: "203.0.113.7", country: null, addressBlocked: true },
                })}
            />,
        );
        expect(screen.queryByText("Direct visitors")).toBeNull();
        expect(screen.getByText("Until removed")).toBeTruthy();
        expect(screen.getByText(/Your own address, 203.0.113.7, is blocked/)).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Unblock 203.0.113.7" }));
        await waitFor(() =>
            expect(sent(securityContracts.removeBlockedAddress)).toEqual([
                { params: { computeId: "compute-1" }, body: { addressId: "a-2" } },
            ]),
        );
    });

    it("explains an empty list and warns before blocking the viewer's own address", async () => {
        render(
            <BlockedAddresses
                computeId="compute-1"
                view={view({ viewer: { address: "203.0.113.9", country: null, addressBlocked: false } })}
            />,
        );
        expect(screen.getByText(/No address is blocked/)).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Block address" }));
        fireEvent.change(await screen.findByLabelText("Address or range"), { target: { value: "203.0.113.9" } });
        expect(await screen.findByText(/This is your own address/)).toBeTruthy();
    });
});

function required<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error("missing");
    return value;
}
