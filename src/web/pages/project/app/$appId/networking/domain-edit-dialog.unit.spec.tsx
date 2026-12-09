import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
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
vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        onValueChange,
        options,
        triggerProps,
    }: {
        value: string;
        onValueChange: (value: string) => void;
        options: { value: string; label: string }[];
        triggerProps?: { "aria-label"?: string };
    }) => (
        <select
            aria-label={triggerProps?.["aria-label"]}
            value={value}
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

const domainOptions = {
    builtInDomain: "acme.fastploy.app",
    suggestedSubdomain: "web-acme",
    appSubdomain: "web",
    domains: [
        { id: "domain-1", name: "example.com", status: "PENDING" },
        { id: "domain-2", name: "shop.dev", status: "VERIFIED" },
    ],
};

let api: ReturnType<typeof createTestApi>;
beforeEach(() => {
    api = createTestApi();
    api.answer(domainContracts.getAppDomainOptions, domainOptions);
    api.answer(domainContracts.saveAppDomain, { appDomainId: "app-domain-1", status: "WAITING_FOR_DEPLOYMENT" });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

async function openDialog(ports: number[]) {
    render(
        <DomainEditDialog appId="app-1" ports={ports}>
            <button type="button">Open</button>
        </DomainEditDialog>,
        { wrapper: api.wrapper },
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open" })));
    await waitFor(() => expect(screen.getByLabelText("Subdomain")).toBeTruthy());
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
        expect(api.calls.find(({ contract }) => contract === domainContracts.saveAppDomain)).toMatchObject({
            params: { appId: "app-1" },
            body: { subdomain: "web", domainId: "domain-1", port: 3000 },
        }),
    );
});

it("keeps the port picker when the App has ports", async () => {
    await openDialog([3000, 8080]);
    expect(screen.queryByRole("spinbutton", { name: "App port" })).toBeNull();
    expect(screen.getByText("App port")).toBeTruthy();
});

it("starts on the first Organization Domain, and keeps a typed name when the domain changes", async () => {
    await openDialog([3000]);
    const subdomain = screen.getByLabelText("Subdomain") as HTMLInputElement;
    const domain = screen.getByRole("combobox", { name: "Domain" });
    expect(subdomain.value).toBe("web");
    expect(screen.getByText("https://web.example.com")).toBeTruthy();
    expect(screen.getByText(/Finish connecting example.com/)).toBeTruthy();
    // A custom domain is never on the Compute's generated domain.
    expect(screen.queryByRole("option", { name: ".acme.fastploy.app" })).toBeNull();
    fireEvent.change(domain, { target: { value: "domain-2" } });
    expect(subdomain.value).toBe("web");
    expect(screen.getByText("https://web.shop.dev")).toBeTruthy();

    fireEvent.change(subdomain, { target: { value: "shop" } });
    fireEvent.change(domain, { target: { value: "domain-1" } });
    expect(subdomain.value).toBe("shop");
});

it("sends a person without Organization Domains to the Domains page first", async () => {
    api.answer(domainContracts.getAppDomainOptions, { ...domainOptions, domains: [] });
    render(
        <DomainEditDialog appId="app-1" ports={[3000]}>
            <button type="button">Open</button>
        </DomainEditDialog>,
        { wrapper: api.wrapper },
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open" })));
    expect(await screen.findByText(/Add your domain on the/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Domains page" }).getAttribute("href")).toBe("/domains");
    expect(screen.queryByLabelText("Subdomain")).toBeNull();
});

describe("editing a domain", () => {
    const appDomain = (hostname: string, domainId: string | null) => ({
        id: "app-domain-1",
        appId: "app-1",
        hostname,
        domainId,
        pathPrefix: "/api",
        port: 8080,
        cloudflareProxied: false,
        status: "ACTIVE",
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
        await waitFor(() => expect(screen.getByLabelText("Subdomain")).toBeTruthy());
        expect(screen.getByRole("heading", { name: "Edit domain" })).toBeTruthy();
        return (screen.getByLabelText("Subdomain") as HTMLInputElement).value;
    }

    it("starts from the subdomain below its Organization Domain, and saves it with its path and port", async () => {
        expect(await openEdit(appDomain("shop.example.com", "domain-1"))).toBe("shop");

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
        await waitFor(() =>
            expect(api.calls.find(({ contract }) => contract === domainContracts.saveAppDomain)).toMatchObject({
                body: { id: "app-domain-1", subdomain: "shop", domainId: "domain-1", pathPrefix: "/api", port: 8080 },
            }),
        );
    });

    it("starts from the subdomain below the Compute's domain for a generated domain", async () => {
        expect(await openEdit(appDomain("web-acme.acme.fastploy.app", null))).toBe("web-acme");
    });

    it("starts with no subdomain for a domain's apex, or a domain no longer in the Organization", async () => {
        expect(await openEdit(appDomain("example.com", "domain-1"))).toBe("");
        cleanup();
        expect(await openEdit(appDomain("www.gone.test", "domain-9"))).toBe("");
    });
});
