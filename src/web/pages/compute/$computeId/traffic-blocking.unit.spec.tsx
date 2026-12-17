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
import TrafficBlocking from "./traffic-blocking";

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

const traffic = { days: 7, countries: [{ country: "CN", packets: 900 }], addressPackets: 0 };
const blockedChips = () =>
    within(screen.getByRole("list", { name: "Blocked countries" }))
        .queryAllByRole("listitem")
        .map((item) => item.textContent);

describe("CountryBlocking", () => {
    it("blocks countries found by name, from the map and by region, then saves them", async () => {
        const { container } = render(<CountryBlocking computeId="compute-1" view={view({ activity: traffic })} />);
        expect(blockedChips()).toEqual(["Germany"]);
        expect(screen.queryByText("Unsaved changes")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: /Block countries or regions/ }));
        fireEvent.change(await screen.findByLabelText("Find a country"), { target: { value: "fran" } });
        fireEvent.click(await screen.findByLabelText("France"));
        fireEvent.click(required(container.querySelector('[data-country="US"]')));
        expect(blockedChips()).toEqual(["France", "Germany", "United States"]);
        fireEvent.click(screen.getByRole("button", { name: "Unblock Germany" }));
        expect(screen.getByText("Unsaved changes")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Save countries" }));
        await waitFor(() =>
            expect(sent(securityContracts.saveBlockedCountries)).toEqual([
                { params: { computeId: "compute-1" }, body: { countries: ["FR", "US"] } },
            ]),
        );

        fireEvent.click(screen.getByRole("button", { name: /^Oceania/ }));
        expect(screen.getByRole("button", { name: /^Oceania/ }).getAttribute("aria-pressed")).toBe("true");
        fireEvent.click(screen.getByRole("button", { name: /^Oceania/ }));
        fireEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(screen.getByText("No country is blocked")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        expect(screen.getByRole("button", { name: /more$/ })).toBeTruthy();
    });

    it("blocks and unblocks a country from the most dropped list", () => {
        render(<CountryBlocking computeId="compute-1" view={view({ activity: traffic })} />);
        fireEvent.click(screen.getByRole("button", { name: "Block China" }));
        expect(blockedChips()).toEqual(["China", "Germany"]);
        expect(screen.getByText("Blocked", { selector: ".cp-blocked" })).toBeTruthy();
        // The most dropped list comes first; the chip below unblocks it as well.
        fireEvent.click(screen.getAllByRole("button", { name: "Unblock China" })[0]);
        expect(blockedChips()).toEqual(["Germany"]);
    });

    it("warns people who block their own country, and says when nothing is enforced", () => {
        render(
            <CountryBlocking
                computeId="compute-1"
                view={view({
                    lockdownOff: true,
                    outdatedServers: ["test-bed-2"],
                    activity: traffic,
                    viewer: { address: null, country: "DE", addressBlocked: false },
                })}
            />,
        );
        expect(screen.getByText(/You appear to be in Germany/)).toBeTruthy();
        expect(screen.getByRole("link", { name: "IP data by DB-IP" }).getAttribute("href")).toBe("https://db-ip.com");
    });

    it("shows a country's name, its drops and whether it is blocked while hovering it on the map", () => {
        const { container } = render(<CountryBlocking computeId="compute-1" view={view({ activity: traffic })} />);
        fireEvent.pointerMove(required(container.querySelector('[data-country="DE"]')), { clientX: 10, clientY: 10 });
        expect(screen.getByText("None dropped · Blocked, click to unblock")).toBeTruthy();
        fireEvent.pointerLeave(required(container.querySelector('[data-country="DE"]')?.closest("svg")));
        expect(screen.queryByText("None dropped · Blocked, click to unblock")).toBeNull();
    });

    it("says when no country matches", async () => {
        render(<CountryBlocking computeId="compute-1" view={view()} />);
        fireEvent.click(screen.getByRole("button", { name: /Block countries or regions/ }));
        fireEvent.change(await screen.findByLabelText("Find a country"), { target: { value: "atlantis" } });
        expect(screen.getByText("No country matches.")).toBeTruthy();
    });
});

describe("TrafficBlocking", () => {
    it("says when nothing is enforced, and names what is never blocked", async () => {
        renderWithApi(<TrafficBlocking computeId="compute-1" />, (test) =>
            test.answer(
                securityContracts.getTrafficBlocking,
                view({ lockdownOff: true, outdatedServers: ["test-bed-2"] }),
            ),
        );
        expect(await screen.findByText(/Lockdown is off, so the Servers block nothing/)).toBeTruthy();
        expect(screen.getByText(/Update the Server Agent on test-bed-2/)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Never blocked" })).toBeTruthy();
        expect(screen.getByRole("heading", { name: "Blocked addresses" })).toBeTruthy();
        expect(screen.getByRole("heading", { name: "Only Cloudflare" })).toBeTruthy();
    });
});

describe("BlockedActivity", () => {
    const toggle = vi.fn();

    it("explains an empty map", () => {
        render(<BlockedActivity view={view()} selected={new Set()} onToggle={toggle} />);
        expect(screen.getByText("Nothing blocked yet")).toBeTruthy();
    });

    it("ranks countries, shades the map by count, and marks the blocked ones", () => {
        const { container } = render(
            <BlockedActivity
                selected={new Set(["CN"])}
                onToggle={toggle}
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
        expect(screen.getByText("4,052 dropped in 30 days")).toBeTruthy();
        expect([...container.querySelectorAll(".cp-top-row")].map((row) => row.textContent)).toEqual([
            "United States4,000Block",
            "China40BlockedUnblock",
            "Blocked addresses12",
        ]);
        expect(container.querySelector('[data-country="US"]')?.getAttribute("class")).toContain("fill-info");
        expect(container.querySelector('[data-country="CN"]')?.getAttribute("class")).toContain("fill-danger");
        expect(container.querySelector('[data-country="FR"]')?.getAttribute("class")).toContain("fill-surface-active");
        fireEvent.click(required(container.querySelector('[data-country="FR"]')));
        expect(toggle).toHaveBeenCalledWith("FR");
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
        expect(document.querySelector(".cp-exp")?.textContent).toBe("Until removed");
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
        expect((screen.getByRole("button", { name: "Block" }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.change(screen.getByLabelText("Address or range"), { target: { value: "203.0.113.9" } });
        expect(await screen.findByText(/This is your own address/)).toBeTruthy();
    });

    it("blocks an address for the time chosen, with its note", async () => {
        render(<BlockedAddresses computeId="compute-1" view={view()} />);
        fireEvent.change(screen.getByLabelText("Address or range"), { target: { value: "198.51.100.7" } });
        fireEvent.change(screen.getByLabelText("Note"), { target: { value: "Scanner" } });
        fireEvent.click(screen.getByRole("radio", { name: "1 day" }));
        fireEvent.click(screen.getByRole("button", { name: "Block" }));
        await waitFor(() =>
            expect(sent(securityContracts.addBlockedAddress)).toEqual([
                {
                    params: { computeId: "compute-1" },
                    body: { address: "198.51.100.7", note: "Scanner", expiry: "DAY" },
                },
            ]),
        );
        await waitFor(() => expect((screen.getByLabelText("Address or range") as HTMLInputElement).value).toBe(""));
    });

    it("blocks until removed unless a time is chosen", async () => {
        render(<BlockedAddresses computeId="compute-1" view={view()} />);
        expect((screen.getByRole("radio", { name: "Until removed" }) as HTMLInputElement).checked).toBe(true);
        fireEvent.change(screen.getByLabelText("Address or range"), { target: { value: "198.51.100.8" } });
        fireEvent.click(screen.getByRole("button", { name: "Block" }));
        await waitFor(() =>
            expect(sent(securityContracts.addBlockedAddress)).toEqual([
                { params: { computeId: "compute-1" }, body: { address: "198.51.100.8", note: "", expiry: "NEVER" } },
            ]),
        );
    });
});

function required<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error("missing");
    return value;
}
