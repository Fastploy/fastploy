import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { domainContracts } from "@/shared/contracts/app/domains";
import DomainEditDialog from "./domain-edit-dialog";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const domainOptions = {
    appSubdomain: "web",
    domains: [
        { id: "domain-1", name: "example.com", status: "PENDING" },
        { id: "domain-2", name: "shop.example", status: "VERIFIED" },
    ],
};

const setup = {
    hostname: "web.other.example",
    domainName: "other.example",
    status: "PENDING_VERIFICATION",
    statusMessage: null,
    provider: "OTHER",
    offerCloudflare: null,
    askAdminForCloudflare: false,
    records: [
        {
            purpose: "CERTIFICATE",
            type: "CNAME",
            name: "_acme-challenge.other.example",
            value: "a1.acme.fastploy.app",
            state: "MISSING",
        },
        {
            purpose: "TRAFFIC",
            type: "CNAME",
            name: "web.other.example",
            value: "compute-1.fastploy.app",
            state: "FOUND",
        },
    ],
};

let api: ReturnType<typeof createTestApi>;
beforeEach(() => {
    api = createTestApi();
    api.answer(domainContracts.getAppDomainOptions, domainOptions);
    api.answer(domainContracts.saveAppDomain, { appDomainId: "app-domain-1", status: "PENDING_VERIFICATION" });
    api.answer(domainContracts.getAppDomainSetup, setup);
    api.answer(domainContracts.checkAppDomain, { status: "PENDING_VERIFICATION", message: "Waiting." });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const hostnameField = () => screen.getByRole("combobox", { name: "Domain" }) as HTMLInputElement;
const saved = () => api.calls.find(({ contract }) => contract === domainContracts.saveAppDomain);

async function openDialog(ports: number[]) {
    render(
        <DomainEditDialog appId="app-1" ports={ports}>
            <button type="button">Open</button>
        </DomainEditDialog>,
        { wrapper: api.wrapper },
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open" })));
    await waitFor(() => expect(hostnameField()).toBeTruthy());
}

it("asks for the port when the App has none, and saves the custom domain with it", async () => {
    await openDialog([]);
    expect(screen.getByRole("heading", { name: "Add custom domain" })).toBeTruthy();
    const port = screen.getByRole("spinbutton", { name: "App port" }) as HTMLInputElement;
    expect(port.value).toBe("80");
    expect(screen.getByText("The port the App listens on.")).toBeTruthy();

    fireEvent.change(port, { target: { value: "3000" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add custom domain" })));
    await waitFor(() =>
        expect(saved()).toMatchObject({
            params: { appId: "app-1" },
            body: { hostname: "web.shop.example", pathPrefix: "/", port: 3000 },
        }),
    );
});

it("keeps the port picker when the App has ports", async () => {
    await openDialog([3000, 8080]);
    expect(screen.queryByRole("spinbutton", { name: "App port" })).toBeNull();
    expect(screen.getByText("App port")).toBeTruthy();
});

it("starts as the App's name on the first verified domain, and suggests names below every verified one", async () => {
    await openDialog([3000]);
    expect(hostnameField().value).toBe("web.shop.example");
    expect(screen.getByText("On shop.example.")).toBeTruthy();

    fireEvent.change(hostnameField(), { target: { value: "api" } });
    const suggestions = [...document.querySelectorAll("datalist option")].map((option) => option.getAttribute("value"));
    // The pending domain is not offered, but a hostname typed on it is taken.
    expect(suggestions).toEqual(["api.shop.example"]);
    fireEvent.change(hostnameField(), { target: { value: "www.example.com" } });
    expect(screen.getByText("On example.com, which waits for its certificate record.")).toBeTruthy();
    fireEvent.change(hostnameField(), { target: { value: "www.other.example" } });
    expect(screen.getByText("Its domain is added to your Domains too.")).toBeTruthy();
});

it("adds a hostname on a domain nobody added yet, then shows the records it needs and its status", async () => {
    api.answer(domainContracts.getAppDomainOptions, { ...domainOptions, domains: [] });
    await openDialog([3000]);
    expect(hostnameField().value).toBe("");
    fireEvent.change(hostnameField(), { target: { value: "web.other.example" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add custom domain" })));
    await waitFor(() => expect(saved()).toMatchObject({ body: { hostname: "web.other.example" } }));

    expect(await screen.findByRole("region", { name: "Setting up web.other.example" })).toBeTruthy();
    expect(screen.getByText("Add these records at your DNS provider.")).toBeTruthy();
    expect(screen.getByText("_acme-challenge.other.example")).toBeTruthy();
    expect(screen.getByText("Not found yet")).toBeTruthy();
    expect(screen.getByText("Found")).toBeTruthy();
    expect(api.calls.find(({ contract }) => contract === domainContracts.getAppDomainSetup)).toMatchObject({
        params: { appId: "app-1", appDomainId: "app-domain-1" },
    });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check web.other.example again" })));
    await waitFor(() =>
        expect(api.calls.some(({ contract }) => contract === domainContracts.checkAppDomain)).toBe(true),
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("offers to connect Cloudflare for a domain on Cloudflare's nameservers, and asks nothing in a managed zone", async () => {
    api.answer(domainContracts.getAppDomainSetup, { ...setup, provider: "CLOUDFLARE", offerCloudflare: "connect" });
    await openDialog([3000]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add custom domain" })));
    expect(await screen.findByRole("button", { name: "Connect Cloudflare" })).toBeTruthy();
    expect(screen.getByText(/other.example is on Cloudflare/)).toBeTruthy();
    expect(screen.getByText("Or add these records at your DNS provider.")).toBeTruthy();

    cleanup();
    api.answer(domainContracts.getAppDomainSetup, { ...setup, provider: "MANAGED", records: [] });
    await openDialog([3000]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add custom domain" })));
    expect(await screen.findByText("Fastploy adds the DNS records in Cloudflare. Nothing to do.")).toBeTruthy();
    expect(screen.queryByText("_acme-challenge.other.example")).toBeNull();
});

it("connects Cloudflare from the setup and comes back to it, the dialog open on the same domain", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    api.answer(appContracts.startCloudflareConnect, { url: "https://dash.cloudflare.test/consent" });
    api.answer(domainContracts.getAppDomainSetup, { ...setup, provider: "CLOUDFLARE", offerCloudflare: "connect" });
    await openDialog([3000]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add custom domain" })));
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Connect Cloudflare" })));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
    const started = api.calls.find(({ contract }) => contract === appContracts.startCloudflareConnect);
    const { returnTo } = (started?.body ?? {}) as { returnTo?: string };
    expect(new URL(returnTo ?? "", "https://dashboard.test").searchParams.get("domainSetup")).toBe("app-domain-1");
    vi.unstubAllGlobals();

    // Back from Cloudflare: the dialog opens by itself on that domain, which is now managed.
    cleanup();
    window.history.replaceState(null, "", "/projects/p/app/app-1?tab=settings&domainSetup=app-domain-1");
    api.answer(domainContracts.getAppDomainSetup, { ...setup, provider: "MANAGED", records: [] });
    render(
        <DomainEditDialog appId="app-1" ports={[3000]}>
            <button type="button">Open</button>
        </DomainEditDialog>,
        { wrapper: api.wrapper },
    );
    expect(await screen.findByRole("region", { name: "Setting up web.other.example" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Add custom domain" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.location.search).toBe("?tab=settings");
    window.history.replaceState(null, "", "/");
});

it("tells someone who may not connect Cloudflare to ask an admin", async () => {
    api.answer(domainContracts.getAppDomainSetup, { ...setup, provider: "CLOUDFLARE", askAdminForCloudflare: true });
    await openDialog([3000]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add custom domain" })));
    expect(
        await screen.findByText(
            "other.example is on Cloudflare. Ask an admin to connect Cloudflare and Fastploy adds the records.",
        ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Cloudflare" })).toBeNull();
});

describe("editing a domain", () => {
    const appDomain = (hostname: string, domainId: string | null, status = "ACTIVE") => ({
        id: "app-domain-1",
        appId: "app-1",
        hostname,
        domainId,
        pathPrefix: "/api",
        port: 8080,
        cloudflareProxied: false,
        status,
        createdAt: new Date(),
        updatedAt: new Date(),
    });

    async function openEdit(domain: ReturnType<typeof appDomain>) {
        render(
            <DomainEditDialog appId="app-1" ports={[3000, 8080]} appDomain={domain}>
                <button type="button">Open</button>
            </DomainEditDialog>,
            { wrapper: api.wrapper },
        );
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open" })));
        await waitFor(() => expect(hostnameField()).toBeTruthy());
        expect(screen.getByRole("heading", { name: "Edit domain" })).toBeTruthy();
        return hostnameField();
    }

    it("keeps its hostname and saves it with its path and port", async () => {
        const field = await openEdit(appDomain("shop.example.com", "domain-1"));
        expect(field.value).toBe("shop.example.com");
        expect(field.readOnly).toBe(true);
        expect(screen.queryByRole("region", { name: /Setting up/ })).toBeNull();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
        await waitFor(() =>
            expect(saved()).toMatchObject({
                body: { id: "app-domain-1", hostname: "shop.example.com", pathPrefix: "/api", port: 8080 },
            }),
        );
    });

    it("shows what a custom domain on its way still needs, never for a generated one", async () => {
        await openEdit(appDomain("web.other.example", "domain-1", "PENDING_VERIFICATION"));
        expect(await screen.findByRole("region", { name: "Setting up web.other.example" })).toBeTruthy();
        cleanup();
        await openEdit(appDomain("web-acme.acme.fastploy.app", null, "PENDING_DNS"));
        expect(screen.queryByRole("region", { name: /Setting up/ })).toBeNull();
    });
});
