import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { domainContracts } from "@/shared/contracts/app/domains";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./add-domain-dialog", () => ({
    AddDomainDialog: ({ computes }: { computes: { name: string }[] }) => (
        <p>Add domain to {computes.map(({ name }) => name).join(", ")}</p>
    ),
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
    expect(screen.getByText("Add domain to Production")).toBeTruthy();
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
