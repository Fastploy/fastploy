import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { domainContracts } from "@/shared/contracts/app/domains";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./add-domain-dialog", () => ({ AddDomainDialog: () => <p>Add domain</p> }));
vi.mock("./add-from-cloudflare-dialog", () => ({
    AddFromCloudflare: ({ offer }: { offer: string }) => <p>Cloudflare: {offer}</p>,
}));
vi.mock("./domains-list", () => ({
    DomainsList: ({ domains }: { domains: { name: string; checking?: boolean }[] }) => (
        <ul>
            {domains.map((domain) => (
                <li key={domain.name}>
                    {domain.name}: {domain.checking ? "checking" : "checked"}
                </li>
            ))}
        </ul>
    ),
}));

import DomainsPage from "./page";

/** The test API's providers inside a router at `url`, for components that link or navigate. */
function withRouting(api: ReturnType<typeof createTestApi>, routing = createTestRouter("/domains")) {
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

afterEach(cleanup);

const can = {
    manageOrganization: true,
    manageTeam: true,
    manageIntegrations: true,
    manageCompute: true,
    manageDomains: true,
    accessBackups: true,
    operator: null,
};
const me = (manageDomains: boolean) => ({
    user: { id: "u", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role: manageDomains ? "admin" : "member" },
    organizations: [{ id: "org-1", name: "Acme" }],
    platformRole: null,
    can: { ...can, manageDomains },
    projects: {},
    apps: {},
});
const row = (name: string, checking: boolean) => ({
    id: name,
    name,
    status: "VERIFIED",
    statusMessage: null,
    computeId: null,
    records: [],
    dnsError: null,
    checking,
    cloudflare: null,
    appDomains: [],
});

it("shows the stored Domains at once, then the ones whose DNS was read", async () => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me(true));
    api.answer(domainContracts.listDomains, {
        domains: [row("example.com", true)],
        builtIn: [],
        computes: [{ id: "compute-1", name: "Production" }],
        offerCloudflare: null,
    });
    let release: (value: unknown) => void = () => undefined;
    api.answer(domainContracts.checkDomains, () => new Promise((resolve) => (release = resolve)));
    render(<DomainsPage />, { wrapper: withRouting(api) });
    expect(await screen.findByText("example.com: checking")).toBeTruthy();
    expect(screen.getByText("Add domain")).toBeTruthy();
    // Nothing to add from on a platform without Cloudflare.
    expect(screen.queryByText(/^Cloudflare:/)).toBeNull();
    release([row("example.com", false)]);
    expect(await screen.findByText("example.com: checked")).toBeTruthy();
});

it("shows No access to someone who does not manage Domains", async () => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me(false));
    render(<DomainsPage />, { wrapper: withRouting(api) });
    await waitFor(() => expect(screen.getByText("No access")).toBeTruthy());
    expect(api.calls.some(({ contract }) => contract === domainContracts.listDomains)).toBe(false);
});

it("sums the Domains up under the title: how many, how many are not connected yet, and whether Cloudflare is connected", async () => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me(true));
    const waiting = { ...row("waiting.test", false), status: "PENDING" };
    api.answer(domainContracts.listDomains, {
        domains: [row("example.com", false), waiting],
        builtIn: [],
        computes: [{ id: "compute-1", name: "Production" }],
        offerCloudflare: "add",
    });
    api.answer(domainContracts.checkDomains, [row("example.com", false), waiting]);
    api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
    api.answer(appContracts.listAlerts, []);
    render(<DomainsPage />, { wrapper: withRouting(api) });
    expect(await screen.findByText("2 Domains")).toBeTruthy();
    expect(screen.getByText("0 App domains")).toBeTruthy();
    expect(screen.getByText("1 not connected yet")).toBeTruthy();
    expect(screen.getByText("Cloudflare connected")).toBeTruthy();
});

it("says what every App has anyway while there are no Domains", async () => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me(true));
    const listing = {
        domains: [],
        builtIn: [{ computeId: "compute-1", name: "acme.fastploy.test", appDomains: [] }],
        computes: [{ id: "compute-1", name: "Production" }],
        offerCloudflare: null,
    };
    api.answer(domainContracts.listDomains, listing);
    api.answer(domainContracts.checkDomains, []);
    api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
    api.answer(appContracts.listAlerts, []);
    render(<DomainsPage />, { wrapper: withRouting(api) });
    expect(await screen.findByText("Every web App also has a generated domain")).toBeTruthy();
    expect(screen.queryByText("Cloudflare connected")).toBeNull();
});

it("still lists the Domains when the Projects fail to load, and says what is missing", async () => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me(true));
    api.answer(domainContracts.listDomains, {
        domains: [row("example.com", false)],
        builtIn: [],
        computes: [{ id: "compute-1", name: "Production" }],
        offerCloudflare: null,
    });
    api.answer(domainContracts.checkDomains, [row("example.com", false)]);
    api.answer(appContracts.listProjectNames, new ApiProblem(500, { detail: "Database unavailable" }));
    api.answer(appContracts.listAlerts, []);
    render(<DomainsPage />, { wrapper: withRouting(api) });
    expect(await screen.findByText(/couldn't load your Projects/)).toBeTruthy();
    expect(screen.getByText("example.com: checked")).toBeTruthy();
    api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/couldn't load your Projects/)).toBeNull());
});
