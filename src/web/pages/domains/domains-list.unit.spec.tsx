import { cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { type AppDomainRow, type DomainRow, domainContracts } from "@/shared/contracts/app/domains";
import type { DomainDnsRecord } from "@/shared/model/domain.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({
    verify: vi.fn(),
    remove: vi.fn(),
    confirm: vi.fn(),
    params: new URLSearchParams(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        options,
        onValueChange,
        triggerProps,
    }: {
        value: string | undefined;
        options: { value: string; label: string }[];
        onValueChange: (value: string) => void;
        triggerProps?: { "aria-label"?: string };
    }) => (
        <select
            aria-label={triggerProps?.["aria-label"]}
            value={value ?? ""}
            onChange={(event) => onValueChange(event.target.value)}
        >
            <option value="">Choose a Compute</option>
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    ),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));

import { DomainsList } from "./domains-list";

const record = (overrides: Partial<DomainDnsRecord>): DomainDnsRecord => ({
    purpose: "CERTIFICATE",
    type: "CNAME",
    name: "_acme-challenge.example.com",
    value: "example.com.acme.fastploy.test",
    state: "FOUND",
    ...overrides,
});

const domain = (overrides: Partial<DomainRow>): DomainRow => ({
    id: "domain-1",
    name: "example.com",
    status: "VERIFIED",
    statusMessage: null,
    computeId: "compute-1",
    records: [
        record({}),
        record({ purpose: "TRAFFIC", type: "A", name: "*.example.com", value: "1.1.1.1", state: "PROXIED" }),
        record({ purpose: "TRAFFIC", type: "A", name: "*.example.com", value: "2.2.2.2", state: "PROXIED" }),
    ],
    dnsError: null,
    cloudflare: null,
    appDomains: [],
    ...overrides,
});

const appDomainRow = (overrides: Partial<AppDomainRow>): AppDomainRow => ({
    id: "r1",
    address: "www.example.com",
    status: "ACTIVE",
    statusMessage: null,
    app: { id: "app-1", name: "Web", projectId: "p-1", environmentId: "e-1" },
    ...overrides,
});

const computes = [{ id: "compute-1", name: "Production" }];

let api: ReturnType<typeof createTestApi>;
/** The app's layout provides tooltips, which the DNS delay hint uses; the Domain changes answer through `mocks`. */
function render(ui: ReactElement) {
    api = createTestApi();
    api.answer(domainContracts.verifyDomain, () => mocks.verify());
    api.answer(domainContracts.removeDomain, () => mocks.remove());
    const routing = createTestRouter(`/domains?${mocks.params}`);
    return renderUi(
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{ui}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>,
    );
}
const paramsOf = (contract: unknown) =>
    api.calls.filter((call) => call.contract === contract).map(({ params }) => params);

/** A domain's group in the list: its head row, what it asks for and its App domains. */
const group = (name: string) => within(screen.getByRole("button", { name }).closest("li") as HTMLElement);
const head = (name: string) => screen.getByRole("button", { name }).closest(".dom-head") as HTMLElement;

/** Opens a domain's sheet from its row, the way people do. */
function openSheet(name = "example.com") {
    fireEvent.click(screen.getAllByRole("button", { name: new RegExp(name.replaceAll(".", "\\.")) })[0]);
    return within(screen.getByRole("dialog"));
}

describe("DomainsList", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.params = new URLSearchParams();
        window.history.replaceState(null, "", "/domains");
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

    it("says there are no domains yet, leaving the one Add button to the page header", () => {
        render(<DomainsList domains={[]} computes={computes} />);
        expect(screen.getByText("No Domains yet")).toBeTruthy();
        // The page header already says what domains are for.
        expect(screen.queryByText("Add a domain you own.")).toBeNull();
        expect(screen.queryByRole("button", { name: "Add domain" })).toBeNull();
    });

    it("brings a search and a Compute filter for many domains, and folds each one's App domains after five", () => {
        const twoComputes = [...computes, { id: "compute-2", name: "Spare" }];
        const places = new Map([
            ["e-1", { project: "Shop", environment: "Production", computeId: "compute-1" }],
            ["e-2", { project: "Shop", environment: "Staging", computeId: "compute-2" }],
        ]);
        const domains = Array.from({ length: 6 }, (_, index) =>
            domain({ id: `domain-${index}`, name: `site-${index}.test`, records: [], computeId: null }),
        );
        domains[0].appDomains = Array.from({ length: 8 }, (_, index) =>
            appDomainRow({ id: `a-${index}`, address: `app-${index}.site-0.test` }),
        );
        domains[1].appDomains = [
            appDomainRow({
                id: "staging",
                address: "staging.site-1.test",
                app: { id: "app-2", name: "Checkout", projectId: "p-1", environmentId: "e-2" },
            }),
        ];
        render(<DomainsList domains={domains} computes={twoComputes} places={places} />);
        expect(screen.getAllByText(/^site-\d\.test$/)).toHaveLength(6);
        expect(screen.getByText("app-4.site-0.test")).toBeTruthy();
        expect(screen.queryByText("app-5.site-0.test")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Show all 8 App domains" }));
        expect(screen.getByText("app-7.site-0.test")).toBeTruthy();

        const search = screen.getByRole("searchbox", { name: "Search domains" });
        fireEvent.change(search, { target: { value: "checkout" } });
        expect(screen.getAllByText(/^site-\d\.test$/).map((node) => node.textContent)).toEqual(["site-1.test"]);
        fireEvent.change(search, { target: { value: "site-3" } });
        expect(screen.getAllByText(/^site-\d\.test$/).map((node) => node.textContent)).toEqual(["site-3.test"]);
        fireEvent.change(search, { target: { value: "nothing-here" } });
        expect(screen.getByText("No Domain or App domain matches.")).toBeTruthy();
        expect(screen.getByRole("combobox", { name: "Compute: All" })).toBeTruthy();
    });

    it("sums up a domain in its group: status, the Compute serving every subdomain and how many App domains are live", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        appDomains: [appDomainRow({}), appDomainRow({ id: "r2", status: "ISSUING_CERTIFICATE" })],
                    }),
                    domain({ id: "domain-2", name: "other.test", computeId: null, records: [] }),
                    domain({
                        id: "domain-3",
                        name: "broken.test",
                        records: [],
                        appDomains: [
                            appDomainRow({ status: "ERROR", statusMessage: "Web no longer serves port 8080." }),
                        ],
                    }),
                ]}
                computes={computes}
            />,
        );
        expect(group("example.com").getByText("Connected")).toBeTruthy();
        expect(group("example.com").getByText("Production")).toBeTruthy();
        expect(group("example.com").getByText("1 of 2 live")).toBeTruthy();
        expect(group("example.com").getByText("Securing")).toBeTruthy();
        expect(group("other.test").getByText("Each App's Compute")).toBeTruthy();
        expect(group("other.test").getByText("No App domains")).toBeTruthy();
        expect(group("other.test").getByText(/No App domains yet/)).toBeTruthy();
        expect(group("broken.test").getByText("1 needs attention")).toBeTruthy();
        expect(group("broken.test").getByText("Web no longer serves port 8080.")).toBeTruthy();
        // A connected domain asks for nothing, so it has no Check DNS.
        expect(group("example.com").queryByRole("button", { name: /Check DNS/ })).toBeNull();
    });

    it("names each App domain's App with its Project and Environment, linking to its Networking settings", () => {
        const places = new Map([["e-1", { project: "Shop", environment: "Production", computeId: "compute-1" }]]);
        render(
            <DomainsList domains={[domain({ appDomains: [appDomainRow({})] })]} computes={computes} places={places} />,
        );
        const row = group("example.com");
        expect(row.getByText("· Shop · Production")).toBeTruthy();
        expect(row.getByRole("link", { name: /^Web/ }).getAttribute("href")).toBe("/p-1/e-1/app-1/settings#networking");
        expect(row.getByRole("link", { name: "Visit www.example.com" }).getAttribute("href")).toBe(
            "https://www.example.com",
        );
        expect(row.getByRole("button", { name: "Copy URL of www.example.com" })).toBeTruthy();
        expect(row.getByRole("link", { name: "Networking settings of Web" })).toBeTruthy();
    });

    it("names the Compute a Domain serves every subdomain from, even one being removed", () => {
        render(
            <DomainsList
                domains={[domain({}), domain({ id: "domain-2", name: "gone.test", computeId: "compute-gone" })]}
                computes={computes}
            />,
        );
        expect(group("gone.test").getByText("A Compute being removed")).toBeTruthy();
        expect(group("gone.test").queryByText("Each App's Compute")).toBeNull();
    });

    it("says how many records a waiting domain still needs at its provider, and opens them", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        status: "PENDING",
                        records: [
                            record({ state: "PROPAGATING" }),
                            record({ purpose: "TRAFFIC", name: "*.example.com", state: "MISMATCH" }),
                            record({ purpose: "TRAFFIC", name: "example.com", state: "FOUND" }),
                        ],
                    }),
                ]}
                computes={computes}
            />,
        );
        const row = group("example.com");
        expect(row.getByText("2 of 3 records not in place at your DNS provider")).toBeTruthy();
        expect(row.getByRole("button", { name: /Check DNS/ })).toBeTruthy();
        fireEvent.click(row.getByRole("button", { name: "DNS records" }));
        expect(within(screen.getByRole("dialog")).getByText("Points elsewhere")).toBeTruthy();
    });

    it("shows an open certificate Alert on the domain it links to", () => {
        const alerts = new Map([
            [
                "domain-1",
                [
                    {
                        id: "alert-1",
                        kind: "CERTIFICATE_EXPIRING" as const,
                        subjectName: "example.com",
                        detail: "The HTTPS certificate for example.com expires on 2 Jan 2027 and hasn't renewed.\nACME said no.",
                    },
                ],
            ],
        ]);
        render(<DomainsList domains={[domain({})]} computes={computes} alerts={alerts} />);
        const row = group("example.com");
        expect(row.getByText("HTTPS certificate expiring.")).toBeTruthy();
        expect(row.getByText(/expires on 2 Jan 2027 and hasn't renewed\.$/)).toBeTruthy();
        expect(row.queryByText(/ACME said no/)).toBeNull();
        expect(row.getByRole("link", { name: "Alerts" }).getAttribute("href")).toBe("/alerts");
    });

    it("lists a started App's domain as Starting, not yet live", () => {
        render(
            <DomainsList
                domains={[domain({ appDomains: [appDomainRow({}), appDomainRow({ id: "r2", status: "STARTING" })] })]}
                computes={computes}
            />,
        );
        expect(screen.getByText("1 of 2 live")).toBeTruthy();
        expect(openSheet().getByText("Starting")).toBeTruthy();
    });

    it("opens a connected domain with its Compute, App domains and folded records", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        appDomains: [
                            appDomainRow({
                                id: "r1",
                                address: "api.example.com",
                                app: { id: "app-1", name: "API", projectId: "p-1", environmentId: "e-1" },
                            }),
                            appDomainRow({
                                id: "r2",
                                address: "web.example.com",
                                status: "PENDING_DNS",
                                statusMessage: "Waiting for DNS records. Add CNAME web.example.com.",
                                app: { id: "app-2", name: "Web", projectId: "p-1", environmentId: "e-1" },
                            }),
                        ],
                    }),
                ]}
                computes={computes}
            />,
        );
        const sheet = openSheet();
        expect(sheet.getByText("Connected")).toBeTruthy();
        expect(sheet.getByRole("combobox", { name: "Compute" })).toBeTruthy();
        expect(sheet.getByRole("link", { name: "API" }).getAttribute("href")).toBe(
            "/p-1/e-1/app-1/settings#networking",
        );
        expect(sheet.getByText("Live")).toBeTruthy();
        expect(sheet.getByText("Waiting for DNS")).toBeTruthy();
        // The records below say what to add, so the App domain does not say it again.
        expect(sheet.queryByText("Waiting for DNS records. Add CNAME web.example.com.")).toBeNull();
        expect(sheet.queryByRole("button", { name: /Check DNS/ })).toBeNull();
        const folded = sheet.getByText("DNS records").closest("details") as HTMLDetailsElement;
        expect(folded.open).toBe(false);
        expect(within(folded).getByText("Found")).toBeTruthy();
        expect(within(folded).getAllByText("Through Cloudflare")).toHaveLength(2);
        expect(within(folded).getByText("Keeps HTTPS working for example.com, and proves it is yours")).toBeTruthy();
        // DNS providers take one address per A record, so each Server address is its own row.
        expect(within(folded).getByText("Sends every name under example.com to your Servers")).toBeTruthy();
        expect(within(folded).getByText("The same name again, for your next Server")).toBeTruthy();
        expect(within(folded).getByText("2.2.2.2")).toBeTruthy();
        expect(window.location.search).toBe("?domain=domain-1");
    });

    it("asks which Compute serves every subdomain when there are several, changes it, and turns it off", async () => {
        const served: unknown[] = [];
        const twoComputes = [...computes, { id: "compute-2", name: "Spare" }];
        render(
            <DomainsList
                domains={[domain({ computeId: null }), domain({ id: "domain-2", name: "shop.example" })]}
                computes={twoComputes}
            />,
        );
        api.answer(domainContracts.setEverySubdomain, ({ body }) => {
            served.push(body);
            return { message: "Saved" };
        });
        let sheet = openSheet();
        expect(sheet.getByText("Only the hostnames your Apps use are served, each on its App's Compute.")).toBeTruthy();
        expect(sheet.queryByRole("combobox", { name: "Compute" })).toBeNull();
        fireEvent.click(sheet.getByRole("switch", { name: "Serve every subdomain" }));
        // Nothing is sent until a Compute is chosen.
        expect(sheet.getByText("Choose the Compute every subdomain goes to.")).toBeTruthy();
        expect(served).toEqual([]);
        fireEvent.change(sheet.getByRole("combobox", { name: "Compute" }), { target: { value: "compute-2" } });
        await waitFor(() => expect(served).toEqual([{ computeId: "compute-2" }]));
        expect(paramsOf(domainContracts.setEverySubdomain)).toEqual([{ domainId: "domain-1" }]);
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Saved"));

        cleanup();
        render(<DomainsList domains={[domain({ id: "domain-2", name: "shop.example" })]} computes={twoComputes} />);
        api.answer(domainContracts.setEverySubdomain, ({ body }) => {
            served.push(body);
            return { message: "Saved" };
        });
        sheet = openSheet("shop.example");
        expect(sheet.getByText(/Any name under shop.example reaches this Compute/)).toBeTruthy();
        fireEvent.click(sheet.getByRole("switch", { name: "Serve every subdomain" }));
        await waitFor(() => expect(served).toEqual([{ computeId: "compute-2" }, { computeId: null }]));
    });

    it("serves every subdomain from the only Compute at once", async () => {
        const served: unknown[] = [];
        render(<DomainsList domains={[domain({ computeId: null })]} computes={computes} />);
        api.answer(domainContracts.setEverySubdomain, ({ body }) => {
            served.push(body);
            return { message: "Saved" };
        });
        fireEvent.click(openSheet().getByRole("switch", { name: "Serve every subdomain" }));
        await waitFor(() => expect(served).toEqual([{ computeId: "compute-1" }]));
    });

    it("guides DNS setup for a domain that is still waiting, explaining the delay once", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        status: "PENDING",
                        statusMessage: "Certificate record not found yet. We'll keep checking.",
                        records: [
                            record({ name: "_acme-challenge.deep.example.com", state: "MISSING" }),
                            record({
                                purpose: "TRAFFIC",
                                name: "*.example.com",
                                value: "compute-abc.fastploy.test",
                                state: "MISMATCH",
                                found: [
                                    { type: "A", value: "9.9.9.9" },
                                    { type: "A", value: "9.9.9.10" },
                                ],
                            }),
                            record({
                                purpose: "TRAFFIC",
                                name: "*.other.example.com",
                                state: "MISMATCH",
                                found: [{ type: "CNAME", value: "old.herokudns.com" }],
                            }),
                            record({ purpose: "TRAFFIC", name: "shop.example.com", state: "PROPAGATING" }),
                            record({ purpose: "TRAFFIC", name: "example.com", state: "FOUND" }),
                        ],
                        appDomains: [appDomainRow({ status: "PENDING_VERIFICATION" })],
                    }),
                ]}
                computes={[]}
                offerCloudflare="connect"
            />,
        );
        const sheet = openSheet();
        // The App domain waits on the domain, whose status the header already shows once.
        expect(sheet.getAllByText("Waiting for DNS")).toHaveLength(1);
        expect(sheet.getByText("www.example.com")).toBeTruthy();
        expect(sheet.getByText("Add these records at your DNS provider.")).toBeTruthy();
        expect(sheet.getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe("/docs/domains");
        expect(sheet.getByRole("button", { name: "More information" })).toBeTruthy();
        expect(sheet.queryByText(/within minutes/)).toBeNull();
        expect(sheet.getByText("Not found yet")).toBeTruthy();
        // A record that points elsewhere names the type and value DNS shows instead.
        expect(sheet.getAllByText("Points elsewhere")).toHaveLength(2);
        expect(sheet.getByText("DNS shows A 9.9.9.9, 9.9.9.10")).toBeTruthy();
        expect(sheet.getByText("DNS shows CNAME old.herokudns.com")).toBeTruthy();
        expect(sheet.getByText("Propagating")).toBeTruthy();
        expect(sheet.getByText("Found")).toBeTruthy();
        expect(sheet.getByText("For HTTPS on this domain")).toBeTruthy();
        expect(
            sheet.getByText("Sends example.com to your Servers. At the root, use CNAME flattening or an ALIAS record"),
        ).toBeTruthy();
        expect(sheet.getByText("Certificate record not found yet. We'll keep checking.")).toBeTruthy();
        // With no Compute to choose, the switch waits for one.
        expect(sheet.getByRole("switch", { name: "Serve every subdomain" }).hasAttribute("disabled")).toBe(true);
        expect(sheet.getByRole("link", { name: "Connect Cloudflare" }).getAttribute("href")).toBe(
            "/settings/integrations",
        );
    });

    it("offers to add another Cloudflare account when the domain's zone is in none of those connected", () => {
        render(
            <DomainsList
                domains={[domain({ records: [record({ state: "MISSING" })] })]}
                computes={computes}
                offerCloudflare="add"
            />,
        );
        const sheet = openSheet();
        expect(sheet.getByText(/In another Cloudflare account\?/)).toBeTruthy();
        expect(sheet.getByRole("link", { name: "Add the account" }).getAttribute("href")).toBe(
            "/settings/integrations",
        );
    });

    it("warns once about Cloudflare's Flexible SSL, not again on the App domain it breaks", () => {
        const sslMessage = "Cloudflare SSL is set to Flexible. Set it to Full (strict) so HTTPS works.";
        render(
            <DomainsList
                domains={[
                    domain({
                        cloudflare: {
                            proxied: true,
                            sslMode: "flexible",
                            retrying: false,
                            refused: false,
                            sslWritable: false,
                        },
                        records: [record({ state: "MISSING" })],
                        appDomains: [appDomainRow({ status: "ERROR", statusMessage: sslMessage })],
                    }),
                ]}
                computes={computes}
                offerCloudflare="connect"
            />,
        );
        const sheet = openSheet();
        expect(sheet.getAllByText("Setting up").length).toBeGreaterThan(0);
        expect(sheet.getAllByText(/Cloudflare SSL is set to Flexible/)).toHaveLength(1);
        expect(sheet.getByText("Needs attention")).toBeTruthy();
        expect(sheet.getByText("Through Cloudflare")).toBeTruthy();
        expect(sheet.queryByRole("link", { name: "Connect Cloudflare" })).toBeNull();
        // The proxy is chosen per App domain, on the App.
        expect(
            sheet.getAllByRole("switch").map((control) => control.getAttribute("aria-label") ?? control.id),
        ).toHaveLength(1);
        expect(sheet.getByRole("switch", { name: "Serve every subdomain" })).toBeTruthy();
    });

    it("folds Cloudflare's own error text into Technical details", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        cloudflare: {
                            proxied: false,
                            sslMode: null,
                            retrying: false,
                            refused: false,
                            sslWritable: false,
                        },
                        statusMessage: "Couldn't update the records in Cloudflare. Retrying.\nRecord already exists",
                    }),
                ]}
                computes={computes}
            />,
        );
        // A managed domain whose records were not written is not connected, whatever its DNS shows.
        expect(screen.getByText("Needs attention")).toBeTruthy();
        const sheet = openSheet();
        expect(sheet.getByText("Couldn't update the records in Cloudflare. Retrying.")).toBeTruthy();
        const details = sheet.getByText("Technical details").closest("details") as HTMLDetailsElement;
        expect(details.open).toBe(false);
        expect(within(details).getByText("Record already exists")).toBeTruthy();
    });

    it("says a domain needs attention, and where to fix it, while Cloudflare refuses its connection", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        cloudflare: {
                            proxied: false,
                            sslMode: null,
                            retrying: false,
                            refused: true,
                            sslWritable: false,
                        },
                    }),
                ]}
                computes={computes}
            />,
        );
        // Its records are still in place, but Fastploy can no longer change them: it is not connected.
        expect(screen.queryByText("Connected")).toBeNull();
        expect(screen.getByText("Needs attention")).toBeTruthy();
        const listLink = screen.getByRole("link", { name: "Connect Cloudflare again" });
        expect(listLink.getAttribute("href")).toBe("/settings/integrations");
        // Checking DNS can't fix it, so neither the row nor the sheet offers it.
        expect(screen.queryByRole("button", { name: /Check DNS/ })).toBeNull();

        const sheet = openSheet();
        expect(sheet.queryByRole("button", { name: /Check DNS/ })).toBeNull();
        expect(sheet.getByText(/Cloudflare refuses the connection that writes this domain's records/)).toBeTruthy();
        expect(sheet.getByRole("link", { name: "Connect Cloudflare again" }).getAttribute("href")).toBe(
            "/settings/integrations",
        );
    });

    it("says Retrying, not Needs attention, after one failure that usually passes", () => {
        render(
            <DomainsList
                domains={[
                    domain({
                        cloudflare: {
                            proxied: false,
                            sslMode: null,
                            retrying: true,
                            refused: false,
                            sslWritable: false,
                        },
                        statusMessage:
                            "Cloudflare could not take the update just now. The records already there stay as they are, and Fastploy tries again within 15 minutes.\nThe operation was aborted due to timeout",
                    }),
                ]}
                computes={computes}
            />,
        );
        expect(screen.getByText("Retrying")).toBeTruthy();
        expect(screen.queryByText("Needs attention")).toBeNull();
        expect(openSheet().getByText(/Fastploy tries again within 15 minutes/)).toBeTruthy();
    });

    it.each([
        [new ApiProblem(400, { detail: "DNS lookup failed" }), "error", "DNS lookup failed"],
        [new ApiProblem(500, {}), "error", "Something failed on our side. Try again."],
        [{ status: "VERIFIED", name: "example.com", statusMessage: null }, "success", "example.com verified"],
        [{ status: "PENDING", name: "example.com", statusMessage: "Still waiting" }, "info", "Still waiting"],
        [{ status: "PENDING", name: "example.com", statusMessage: null }, "info", "Certificate record not found yet"],
    ] as const)("reports a DNS check result %o", async (result, kind, message) => {
        mocks.verify.mockReturnValue(result);
        render(<DomainsList domains={[domain({ records: [record({ state: "MISSING" })] })]} computes={computes} />);
        const check = openSheet().getByRole("button", { name: /Check DNS/ });
        fireEvent.click(check);
        await waitFor(() => expect(mocks.toast[kind].mock.calls[0]?.[0]).toBe(message));
        expect(paramsOf(domainContracts.verifyDomain)).toEqual([{ domainId: "domain-1" }]);
        await waitFor(() => expect(within(check).queryByText(/Checking/)).toBeNull());
    });

    it("says Verifying while the records are in place but Fastploy has not verified the domain yet", () => {
        render(<DomainsList domains={[domain({ status: "PENDING" })]} computes={computes} />);
        expect(screen.getByText("Verifying")).toBeTruthy();
        expect(screen.queryByText("Connected")).toBeNull();
        expect(openSheet().getByRole("button", { name: /Check DNS/ })).toBeTruthy();
    });

    it("counts a domain connected without the wildcard once every App domain answers through its own record", () => {
        const missingWildcard = [
            record({}),
            record({ purpose: "TRAFFIC", type: "CNAME", name: "*.example.com", state: "MISSING" }),
        ];
        render(
            <DomainsList
                domains={[domain({ records: missingWildcard, appDomains: [appDomainRow({})] })]}
                computes={computes}
            />,
        );
        expect(group("example.com").getByText("Connected")).toBeTruthy();
        cleanup();
        render(
            <DomainsList
                domains={[domain({ records: missingWildcard, appDomains: [appDomainRow({ status: "PENDING_DNS" })] })]}
                computes={computes}
            />,
        );
        expect(within(head("example.com")).getByText("Waiting for DNS")).toBeTruthy();
    });

    it("says a domain is checking DNS while the page still reads it", () => {
        render(<DomainsList domains={[domain({ records: [], checking: true })]} computes={computes} />);
        expect(screen.getByText("Checking DNS")).toBeTruthy();
        expect(screen.queryByText("Waiting for DNS")).toBeNull();
        // Its DNS is being read already, so there is nothing for Check DNS to do yet.
        expect(screen.queryByRole("button", { name: /Check DNS/ })).toBeNull();
    });

    it("keeps the page up and says why when a domain's DNS cannot be read", () => {
        const dnsError = "This Compute needs a public IPv4 address before it can serve web traffic.";
        render(<DomainsList domains={[domain({ records: [], dnsError })]} computes={computes} />);
        expect(screen.getByText("DNS not checked")).toBeTruthy();
        expect(openSheet().getByText(dnsError)).toBeTruthy();
    });

    it("deletes a domain only after a destructive confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<DomainsList domains={[domain({})]} computes={computes} />);
        const remove = openSheet().getByRole("button", { name: "Delete domain" });
        fireEvent.click(remove);
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.confirm).toHaveBeenCalledWith({
            title: "Delete example.com?",
            description: "Fastploy stops serving and renewing HTTPS for it. Remove its DNS records at your provider.",
            okButton: "Delete domain",
            destructive: true,
        });
        expect(mocks.remove).not.toHaveBeenCalled();
        fireEvent.click(remove);
        await waitFor(() => expect(paramsOf(domainContracts.removeDomain)).toEqual([{ domainId: "domain-1" }]));
    });

    it("opens the domain named in the address, such as one just added", () => {
        mocks.params = new URLSearchParams({ domain: "domain-1" });
        render(<DomainsList domains={[domain({})]} computes={computes} />);
        expect(within(screen.getByRole("dialog")).getByText("example.com")).toBeTruthy();
    });

    it("lists each Compute's built-in domain read-only, with its App domains", () => {
        render(
            <DomainsList
                domains={[]}
                builtIn={[
                    {
                        computeId: "compute-1",
                        name: "acme.fastploy.app",
                        appDomains: [appDomainRow({ address: "web.acme.fastploy.app" })],
                    },
                ]}
                computes={computes}
            />,
        );
        expect(screen.getByText("No Domains yet")).toBeTruthy();
        expect(screen.getByText("Built in")).toBeTruthy();
        const sheet = openSheet("acme.fastploy.app");
        expect(sheet.getByText("web.acme.fastploy.app")).toBeTruthy();
        expect(sheet.getByText("Production")).toBeTruthy();
        expect(sheet.queryByRole("button", { name: "Delete domain" })).toBeNull();
        expect(sheet.queryByText("DNS records")).toBeNull();
    });

    it("says on a built-in domain's head when its generated domains need attention", () => {
        render(
            <DomainsList
                domains={[]}
                builtIn={[
                    {
                        computeId: "compute-1",
                        name: "acme.fastploy.app",
                        appDomains: [
                            appDomainRow({ address: "web.acme.fastploy.app" }),
                            appDomainRow({ id: "r2", address: "api.acme.fastploy.app", status: "ERROR" }),
                        ],
                    },
                ]}
                computes={computes}
            />,
        );
        expect(group("acme.fastploy.app").getByText("1 needs attention")).toBeTruthy();
        expect(group("acme.fastploy.app").queryByText("2 generated")).toBeNull();
    });
});
