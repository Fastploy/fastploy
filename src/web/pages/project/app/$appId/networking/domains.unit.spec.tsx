import { act, render as baseRender, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { domainContracts } from "@/shared/contracts/app/domains";
import { AppDomainModel } from "@/shared/model/prisma.model";
import { describeStatus } from "@/shared/status/registry";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import AppDomainsList from "./domains";

const mocks = vi.hoisted(() => ({
    checkAppDomain: vi.fn(),
    setAppDomainCloudflareProxied: vi.fn(),
    toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
    deleteAppDomain: vi.fn(),
    generateAppDomain: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));
vi.mock("./domain-edit-dialog", () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
let api: ReturnType<typeof createTestApi>;
/** Cloudflare domains carry a HelpHint, which needs a TooltipProvider as in the app; the API answers by `mocks`. */
function render(ui: React.ReactElement) {
    api = createTestApi();
    api.answer(domainContracts.checkAppDomain, () => mocks.checkAppDomain());
    api.answer(domainContracts.setAppDomainCloudflareProxied, () => mocks.setAppDomainCloudflareProxied());
    api.answer(domainContracts.deleteAppDomain, () => mocks.deleteAppDomain());
    api.answer(domainContracts.generateAppDomain, () => mocks.generateAppDomain());
    return baseRender(ui, {
        wrapper: ({ children }) => (
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        ),
    });
}
const sent = (contract: unknown) =>
    api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

function appDomain(
    status: string,
    statusMessage: string | null = null,
    overrides: Record<string, unknown> = {},
    domain: { name: string; cloudflareZoneId: string | null; cloudflareZoneName?: string | null } | null = null,
) {
    const parsed = AppDomainModel.parse({
        id: `app-domain-${status}`,
        appId: "app",
        hostname: "shop.example.com",
        domainId: "domain-1",
        pathPrefix: "/",
        port: 80,
        status,
        statusMessage,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
    });
    return { ...parsed, domain };
}

const builtIn = (status: string) =>
    appDomain(status, null, { id: `built-in-${status}`, hostname: "shop.acme.fastploy.app", domainId: null });

const progress = () =>
    within(screen.getByRole("list", { name: "Progress" }))
        .getAllByRole("listitem")
        .map((step) => step.textContent);

it("links a live domain over HTTPS and hides its status message", () => {
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("ACTIVE", "stale")] })} readonly />);
    expect(screen.getByText(describeStatus("appDomain", "ACTIVE").label)).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://shop.example.com/");
    expect(screen.queryByText("stale")).toBeNull();
    expect(screen.queryByLabelText(/Check .* again/)).toBeNull();
});

it.each([
    ["PENDING_DNS", true],
    ["ISSUING_CERTIFICATE", true],
    ["WAITING_FOR_DEPLOYMENT", false],
    ["APP_STOPPED", true],
    ["STARTING", true],
] as const)(
    "explains a %s appDomain, with its message when it says what is left or why HTTPS waits",
    (status, message) => {
        render(
            <AppDomainsList
                app={createTestApp({ domains: [appDomain(status, "Next step for the owner.")] })}
                readonly
            />,
        );
        expect(screen.getByText(describeStatus("appDomain", status).label)).toBeTruthy();
        expect(!!screen.queryByText("Next step for the owner.")).toBe(message);
        expect(screen.queryByRole("link")).toBeNull();
        expect(screen.getByLabelText("Check shop.example.com again")).toBeTruthy();
    },
);

it("says a stopped App's domain waits for the App to start, not for a deploy", () => {
    const stopped = appDomain(
        "APP_STOPPED",
        "HTTPS is ready, but the App is stopped. Start the App to serve this domain.",
    );
    render(<AppDomainsList app={createTestApp({ domains: [stopped] })} readonly />);
    expect(screen.getByText("App stopped")).toBeTruthy();
    expect(screen.getByText(/Start the App to serve this domain\./)).toBeTruthy();
    expect(screen.queryByText("Deploy to go live")).toBeNull();
});

it("says a started App's domain goes live once its Replicas are ready, neither stopped nor waiting for a deploy", () => {
    const starting = appDomain(
        "STARTING",
        "HTTPS is ready. The App is starting; this domain goes live once its Replicas are ready.",
    );
    render(<AppDomainsList app={createTestApp({ domains: [starting] })} readonly />);
    expect(screen.getByText("Starting")).toBeTruthy();
    expect(screen.getByText(/goes live once its Replicas are ready\./)).toBeTruthy();
    expect(screen.queryByText("App stopped")).toBeNull();
    expect(screen.queryByText("Deploy to go live")).toBeNull();
    expect(screen.queryByLabelText("Progress")).toBeNull();
});

it("keeps quiet about DNS on a generated domain, which Fastploy publishes itself", () => {
    const pending = appDomain("PENDING_DNS", "Add an A record.", {
        hostname: "shop.acme.fastploy.app",
        domainId: null,
    });
    render(<AppDomainsList app={createTestApp({ domains: [pending] })} readonly />);
    expect(screen.queryByText("Add an A record.")).toBeNull();
});

it("shows what Check again found at once", async () => {
    mocks.checkAppDomain.mockReturnValue({ status: "ACTIVE", message: "shop.example.com is live" });
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("WAITING_FOR_DEPLOYMENT")] })} readonly />);
    fireEvent.click(screen.getByLabelText("Check shop.example.com again"));
    expect(await screen.findByText(describeStatus("appDomain", "ACTIVE").label)).toBeTruthy();
    expect(mocks.toast.success).toHaveBeenCalledWith("shop.example.com is live");
    expect(sent(domainContracts.checkAppDomain)).toEqual([
        { params: { appId: "app", appDomainId: "app-domain-WAITING_FOR_DEPLOYMENT" }, body: {} },
    ]);
});

it("reports a domain that still waits as news, not as success", async () => {
    mocks.checkAppDomain.mockReturnValue({ status: "PENDING_DNS", message: "Add the record." });
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("PENDING_VERIFICATION")] })} readonly />);
    fireEvent.click(screen.getByLabelText("Check shop.example.com again"));
    await waitFor(() => expect(mocks.toast.info).toHaveBeenCalledWith("Add the record."));
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(screen.getByText(describeStatus("appDomain", "PENDING_DNS").label)).toBeTruthy();
    mocks.checkAppDomain.mockReturnValue(new ApiProblem(400, { detail: "Public DNS could not be checked." }));
    fireEvent.click(screen.getByLabelText("Check shop.example.com again"));
    await waitFor(() => expect(mocks.toast.error.mock.calls[0]?.[0]).toBe("Public DNS could not be checked."));
});

it("shows Fastploy at work, not the owner, on a domain it manages in Cloudflare", () => {
    const zone = { name: "example.com", cloudflareZoneId: "zone-1" };
    render(
        <AppDomainsList
            app={createTestApp({ domains: [appDomain("PENDING_VERIFICATION", null, {}, zone)] })}
            readonly
        />,
    );
    expect(progress()[0]).toBe("Verify domain, in progress");
    cleanup();
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("PENDING_DNS", null, {}, zone)] })} readonly />);
    expect(progress()[2]).toBe("DNS, in progress");
});

it("says which records stay behind before removing a domain, and removes it once confirmed", async () => {
    const zone = { name: "example.com", cloudflareZoneId: "zone-1" };
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("ACTIVE", null, {}, zone)] })} readonly={false} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove domain" })));
    expect(useConfirmDialog.getState().data).toMatchObject({
        title: "Remove shop.example.com?",
        description: "Fastploy also removes the DNS records it wrote for it in Cloudflare.",
    });
    await act(async () => useConfirmDialog.getState().closeDialog(true));
    await waitFor(() =>
        expect(sent(domainContracts.deleteAppDomain)).toEqual([
            { params: { appId: "demo-app", appDomainId: "app-domain-ACTIVE" }, body: undefined },
        ]),
    );
    cleanup();

    render(
        <AppDomainsList
            app={createTestApp({ domains: [appDomain("ACTIVE", null, { pathPrefix: "/api" })] })}
            readonly={false}
        />,
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove domain" })));
    expect(useConfirmDialog.getState().data).toMatchObject({
        title: "Remove shop.example.com/api?",
        description: "DNS records at your provider stay as they are.",
    });
    await act(async () => useConfirmDialog.getState().closeDialog(false));
    expect(mocks.deleteAppDomain).toHaveBeenCalledTimes(1);
});

it("offers Add custom domain even when the App has no ports yet", () => {
    render(<AppDomainsList app={createTestApp({ appPorts: [], domains: [] })} readonly={false} />);
    expect(screen.getByText("No domains yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add custom domain" }).hasAttribute("disabled")).toBe(false);
});

it("lists each domain with whether it is live, its port, and which one is generated", () => {
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("ACTIVE"), builtIn("ACTIVE")] })} readonly />);
    const rows = within(screen.getByRole("list", { name: "Domains" })).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toMatch(/Live· port \d+$/);
    expect(rows[1].textContent).toMatch(/Live· port \d+· Generated$/);
});

it("offers Generate domain only while the App has no generated domain, and generates one", async () => {
    mocks.generateAppDomain.mockReturnValue({ appDomainId: "generated", status: "PENDING_DNS" });
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("ACTIVE")] })} readonly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate domain" }));
    await waitFor(() =>
        expect(sent(domainContracts.generateAppDomain)).toEqual([{ params: { appId: "demo-app" }, body: {} }]),
    );
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [builtIn("ACTIVE")] })} readonly={false} />);
    expect(screen.queryByRole("button", { name: "Generate domain" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add custom domain" })).toBeTruthy();
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [] })} readonly />);
    expect(screen.queryByRole("button", { name: "Generate domain" })).toBeNull();
});

it("shows each step a domain passes, and who the current one waits on", () => {
    render(<AppDomainsList app={createTestApp({ domains: [appDomain("PENDING_DNS")] })} readonly />);
    expect(progress()).toEqual([
        "Verify domain, done",
        "HTTPS certificate, done",
        "DNS, waiting for you",
        "Deploy, not started",
    ]);
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [builtIn("PENDING_DNS")] })} readonly />);
    expect(progress()).toEqual(["HTTPS certificate, done", "DNS, in progress", "Deploy, not started"]);
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [builtIn("ISSUING_CERTIFICATE")] })} readonly />);
    expect(progress()[0]).toBe("HTTPS certificate, in progress");
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [appDomain("ERROR", "Port 8080 is gone.")] })} readonly />);
    expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
    expect(screen.getByText("Port 8080 is gone.")).toBeTruthy();
});

it("offers Cloudflare's proxy per domain, only on domains Fastploy manages in Cloudflare", async () => {
    const zone = { name: "example.com", cloudflareZoneId: "zone-1", cloudflareZoneName: "example.com" };
    const proxied = appDomain("ACTIVE", null, { cloudflareProxied: true }, zone);
    const direct = appDomain("ACTIVE", null, { id: "app-domain-docs", hostname: "docs.example.com" }, zone);
    const deep = appDomain("ACTIVE", null, { id: "app-domain-deep", hostname: "eu.shop.example.com" }, zone);
    const elsewhere = appDomain(
        "ACTIVE",
        null,
        { id: "app-domain-other", hostname: "shop.other.com" },
        {
            name: "other.com",
            cloudflareZoneId: null,
        },
    );
    render(<AppDomainsList app={createTestApp({ domains: [builtIn("ACTIVE"), elsewhere] })} readonly={false} />);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "About Cloudflare's proxy" })).toBeNull();
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [proxied, direct, deep] })} readonly={false} />);
    const switches = screen.getAllByRole("switch", { name: "Through Cloudflare" });
    expect(switches.map((toggle) => toggle.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(screen.getByText("Direct")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "About Cloudflare's proxy" })).toHaveLength(3);
    fireEvent.click(switches[1]);
    await waitFor(() =>
        expect(sent(domainContracts.setAppDomainCloudflareProxied)).toEqual([
            { params: { appId: "app", appDomainId: "app-domain-docs" }, body: { proxied: true } },
        ]),
    );
    cleanup();

    render(<AppDomainsList app={createTestApp({ domains: [proxied] })} readonly />);
    expect(screen.getByRole("switch", { name: "Through Cloudflare" }).hasAttribute("disabled")).toBe(true);
    cleanup();

    // A domain added below its zone: one label below the domain is two below the zone the certificate covers.
    const below = { name: "app.example.com", cloudflareZoneId: "zone-1", cloudflareZoneName: "example.com" };
    const sub = appDomain("ACTIVE", null, { id: "app-domain-sub", hostname: "web.app.example.com" }, below);
    render(<AppDomainsList app={createTestApp({ domains: [sub] })} readonly={false} />);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("Direct")).toBeTruthy();
});
