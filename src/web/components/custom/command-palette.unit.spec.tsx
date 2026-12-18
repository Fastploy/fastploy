import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import type { Me } from "@/web/lib/permissions/use-permissions";
import { useAppStatus, useCommandPalette } from "@/web/lib/states/zustand.states";
import { rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import CommandPalette from "./command-palette";
// The dialog loads the first time the palette opens. Loading it with the spec keeps that import out of the tests.
import "./command-palette-dialog";

const mocks = vi.hoisted(() => ({ push: vi.fn(), pathname: "/", deploy: vi.fn(), toast: vi.fn() }));
vi.mock("@/web/lib/hooks/use-deploy-app", () => ({ useDeployApp: () => mocks.deploy }));
vi.mock("sonner", () => ({ toast: { success: mocks.toast, error: vi.fn() } }));

const none = {
    manageOrganization: false,
    manageTeam: false,
    manageIntegrations: false,
    manageCompute: false,
    manageDomains: false,
    accessBackups: false,
    operator: null,
};
const member: Me = {
    user: { id: "user-1", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role: "member" },
    organizations: [{ id: "org-1", name: "Acme" }],
    platformRole: null,
    can: none,
    projects: { p1: { read: true, createApps: false, deleteApps: false, writeApps: false } },
    apps: { "app-1": "write" },
};
const owner: Me = {
    ...member,
    organization: { id: "org-1", name: "Acme", role: "owner" },
    can: {
        ...none,
        manageOrganization: true,
        manageTeam: true,
        manageIntegrations: true,
        manageCompute: true,
        manageDomains: true,
        accessBackups: true,
    },
    projects: { p1: { read: true, createApps: true, deleteApps: true, writeApps: true } },
    apps: {},
};

const api = {
    id: "app-1",
    name: "api",
    projectId: "p1",
    projectName: "Shop",
    environmentId: "env-1",
    environmentName: "production",
    sourceType: "GIT",
    sourceConfigured: true,
    deleting: false,
};
const worker = { ...api, id: "app-2", name: "worker" };
/** What a domain or commit names of the App it belongs to. */
const apiRef = { appId: "app-1", appName: "api", projectId: "p1", environmentId: "env-1" };
const shopStack = {
    id: "stack-1",
    name: "shop",
    projectId: "p1",
    projectName: "Shop",
    environmentId: "env-1",
    environmentName: "production",
    imported: false,
    path: "deploy/fastploy.yaml",
};
const composeStack = { ...shopStack, id: "stack-2", name: "legacy", imported: true, path: "compose.yaml" };
const resting = {
    projects: [{ id: "p1", name: "Shop" }],
    apps: [api, worker],
    stacks: [shopStack, composeStack],
    appDomains: [],
    commits: [],
    domains: [],
};

beforeAll(() => {
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollIntoView ??= () => {};
});
beforeEach(() => {
    vi.clearAllMocks();
    mocks.deploy.mockResolvedValue(true);
    mocks.pathname = "/";
    useCommandPalette.setState({ isOpen: false });
    useAppStatus.setState({ appStatus: new Map() });
    rememberPref("fp-letter-shortcuts", "on");
});
afterEach(cleanup);

/** The palette in the frame, for `me`, with `page` behind it; the search route answers `palette`. */
function renderPalette(
    me: Me = member,
    palette: (q?: string) => unknown = () => resting,
    page: ReactNode = <p>Page</p>,
) {
    const testApi = createTestApi();
    testApi.answer(appContracts.getMe, me);
    testApi.answer(appContracts.searchPalette, ({ query }) => palette(query.q));
    // Each navigation the palette asks for lands in `mocks.push` as its address.
    const routing = createTestRouter(mocks.pathname);
    routing.navigate.mockImplementation(async ({ href }) => {
        mocks.push(href);
    });
    render(
        <routing.wrapper>
            <testApi.wrapper>
                {page}
                <CommandPalette />
            </testApi.wrapper>
        </routing.wrapper>,
    );
    return testApi;
}

const input = () => screen.getByRole("combobox", { name: "Search or jump" });
const type = (value: string) => fireEvent.change(input(), { target: { value } });
/** Opens the palette and waits for its dialog, which loads the first time. */
async function open() {
    act(() => useCommandPalette.setState({ isOpen: true }));
    await screen.findByRole("combobox", { name: "Search or jump" });
}

it("opens with ⌘K as a named dialog with the search focused, and jumps to a Project", async () => {
    const testApi = renderPalette();
    act(() => void fireEvent.keyDown(document, { key: "k", metaKey: true }));
    expect(await screen.findByRole("dialog", { name: "Search or jump" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(input()));
    fireEvent.click(await screen.findByRole("option", { name: "Shop Project" }));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/p1");
    expect(useCommandPalette.getState().isOpen).toBe(false);
    expect(testApi.calls.filter(({ contract }) => contract === appContracts.searchPalette)).toHaveLength(1);
});

it("lists the Apps and Projects to jump to first, the keyboard on the first of them once they arrive", async () => {
    renderPalette();
    await open();
    const first = await screen.findByRole("option", { name: "api Shop · Production" });
    await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
    expect(screen.getAllByRole("option")[0]).toBe(first);
});

it("runs the highlighted command with Enter, and says each destination's shortcut", async () => {
    renderPalette();
    await open();
    type("deployments");
    const deployments = await screen.findByRole("option", { name: "Deployments" });
    expect(deployments.getAttribute("aria-selected")).toBe("true");
    expect(document.getElementById(deployments.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
        "Shortcut: G then D",
    );
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/deployments");
});

it("offers a Member neither what only admins may open nor a deploy they may not run", async () => {
    mocks.pathname = "/p1/env-1/app-2";
    renderPalette(member);
    await open();
    await screen.findByRole("option", { name: "Open logs" });
    for (const name of [
        /New Project/,
        /^Import Compose/,
        /^Link fastploy/,
        /^Backups/,
        /^Compute/,
        /^Domains/,
        /^Team/,
        /^Deploy$/,
    ])
        expect(screen.queryByRole("option", { name })).toBeNull();
    // Alerts follow their subject: a Member sees those of the Apps they may read.
    expect(screen.getByRole("option", { name: /^Alerts/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /Account and security/ })).toBeTruthy();
});

it("offers an owner every destination and New Project", async () => {
    renderPalette(owner);
    await open();
    fireEvent.click(await screen.findByRole("option", { name: "New Project" }));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/projects?new=project");
    await open();
    for (const name of [
        "Backups",
        "Compute",
        "Domains",
        "Alerts",
        "Team Settings",
        "Integrations Settings",
        "Documentation",
    ])
        expect(screen.getByRole("option", { name })).toBeTruthy();
});

it("puts the App on screen first, and deploys, opens and copies it", async () => {
    mocks.pathname = "/p1/env-1/app-1/settings";
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderPalette(member);
    await open();
    const first = await screen.findByRole("option", { name: "Deploy" });
    expect(screen.getAllByRole("option")[0]).toBe(first);
    fireEvent.click(first);
    expect(mocks.deploy).toHaveBeenCalledExactlyOnceWith(api);

    await open();
    fireEvent.click(await screen.findByRole("option", { name: "Open logs" }));
    expect(mocks.push).toHaveBeenLastCalledWith("/p1/env-1/app-1/overview");

    await open();
    fireEvent.click(await screen.findByRole("option", { name: "Variables" }));
    expect(mocks.push).toHaveBeenLastCalledWith("/p1/env-1/app-1/variables");

    await open();
    fireEvent.click(await screen.findByRole("option", { name: "Copy App ID" }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("App ID copied"));
    expect(writeText).toHaveBeenCalledWith("app-1");
});

it("searches App domains, commits and Domains once typing pauses, and opens what it finds", async () => {
    const searched: (string | undefined)[] = [];
    renderPalette(owner, (q) => {
        searched.push(q);
        return q
            ? {
                  projects: [],
                  apps: [],
                  stacks: [],
                  appDomains: [{ hostname: "shop.example.com", ...apiRef }],
                  commits: [{ sha: "5ab1e2c3d4", message: "Fix the cart", deploymentId: "dep-9", ...apiRef }],
                  domains: [{ id: "d1", name: "shop.example.com" }],
              }
            : resting;
    });
    await open();
    type("s");
    type("sh");
    type("shop");
    fireEvent.click(await screen.findByRole("option", { name: "shop.example.com api" }));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/p1/env-1/app-1/settings#networking");
    // The Projects and Apps came once; the search went out once typing paused.
    expect(searched).toEqual([undefined, "shop"]);

    await open();
    type("5ab1e2");
    fireEvent.click(await screen.findByRole("option", { name: /Fix the cart/ }));
    expect(mocks.push).toHaveBeenLastCalledWith("/deployments/dep-9");

    await open();
    type("shop.example");
    const domain = await screen.findAllByRole("option", { name: /shop\.example\.com/ });
    fireEvent.click(domain.at(-1) as HTMLElement);
    expect(mocks.push).toHaveBeenLastCalledWith("/domains?domain=d1");
});

it("opens a fastploy.yaml Stack's page, and an imported Compose Stack on its Environment's canvas", async () => {
    renderPalette(member);
    await open();
    type("stack");
    fireEvent.click(await screen.findByRole("option", { name: /shop.*Shop · Production · deploy\/fastploy\.yaml/ }));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/p1/env-1/stacks/stack-1");

    await open();
    type("legacy");
    fireEvent.click(await screen.findByRole("option", { name: /legacy.*Compose/ }));
    expect(mocks.push).toHaveBeenLastCalledWith("/p1/env-1");
});

it("finds the ways to make a Stack in an Organization with none, on the canvas there and elsewhere in New Project", async () => {
    mocks.pathname = "/p1/env-1";
    renderPalette(owner, () => ({ ...resting, stacks: [] }));
    await open();
    type("Stack");
    fireEvent.click(await screen.findByRole("option", { name: "Import Compose Each service becomes an App" }));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/p1/env-1?import=compose");
    await open();
    type("Stacks");
    fireEvent.click(await screen.findByRole("option", { name: /^Link fastploy\.yaml/ }));
    expect(mocks.push).toHaveBeenLastCalledWith("/p1/env-1?new=file");
    cleanup();

    mocks.pathname = "/deployments";
    renderPalette(owner, () => ({ ...resting, stacks: [] }));
    await open();
    type("compose");
    fireEvent.click(await screen.findByRole("option", { name: "Import Compose Each service becomes an App" }));
    expect(mocks.push).toHaveBeenLastCalledWith("/projects?new=compose");
    await open();
    type("fastploy.yaml");
    fireEvent.click(await screen.findByRole("option", { name: /^Link fastploy\.yaml/ }));
    expect(mocks.push).toHaveBeenLastCalledWith("/projects?new=file");
});

it("lists no Stack of a Project the person may not read", async () => {
    renderPalette({ ...member, projects: {} });
    await open();
    type("stack");
    await waitFor(() => expect(screen.queryByRole("option", { name: /shop/ })).toBeNull());
    expect(screen.queryByRole("option", { name: /legacy/ })).toBeNull();
});

it("lists deployable Apps only once the person types, and clears the search on close", async () => {
    renderPalette(member);
    await open();
    await screen.findByRole("option", { name: /worker/ });
    expect(screen.queryByRole("option", { name: /Deploy api/ })).toBeNull();
    type("deploy");
    fireEvent.click(await screen.findByRole("option", { name: /Deploy api/ }));
    expect(mocks.deploy).toHaveBeenCalledExactlyOnceWith(api);
    expect(screen.queryByRole("option", { name: /Deploy worker/ })).toBeNull();

    await open();
    expect((input() as HTMLInputElement).value).toBe("");
    type("nothing like this");
    // Until the search has answered, the palette says it is searching rather than that nothing was found.
    expect(screen.getByText("Searching…")).toBeTruthy();
    expect(screen.queryByText("No results found.")).toBeNull();
    expect(await screen.findByText("No results found.")).toBeTruthy();
    fireEvent.keyDown(input(), { key: "Escape" });
    await waitFor(() => expect(useCommandPalette.getState().isOpen).toBe(false));
    await open();
    expect((input() as HTMLInputElement).value).toBe("");
});

it("lists the App on screen's Deploy disabled, with the reason, while it is being deleted or deploying", async () => {
    mocks.pathname = "/p1/env-1/app-1";
    renderPalette(member, () => ({ ...resting, apps: [{ ...api, deleting: true }, worker] }));
    await open();
    const deploy = await screen.findByRole("option", { name: "Deploy Being deleted" });
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(deploy);
    expect(mocks.deploy).not.toHaveBeenCalled();
    cleanup();

    useAppStatus.setState({
        appStatus: new Map([["app-1", { appId: "app-1", deploymentStatus: "BUILDING" } as AppLiveStatusModel]]),
    });
    renderPalette(member);
    await open();
    expect((await screen.findByRole("option", { name: "Deploy Deploying now" })).getAttribute("aria-disabled")).toBe(
        "true",
    );
});

it("starts the keyboard on the first command that can run when the App on screen cannot deploy", async () => {
    mocks.pathname = "/p1/env-1/app-1";
    renderPalette(member, () => ({ ...resting, apps: [{ ...api, sourceConfigured: false }, worker] }));
    await open();
    await screen.findByRole("option", { name: "Deploy Choose a source first" });
    const logs = screen.getByRole("option", { name: "Open logs" });
    await waitFor(() => expect(logs.getAttribute("aria-selected")).toBe("true"));
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/p1/env-1/app-1/overview");
    expect(mocks.deploy).not.toHaveBeenCalled();
});

describe("G then a letter", () => {
    const press = (key: string, target: Element = document.body, init: Partial<KeyboardEventInit> = {}) =>
        fireEvent.keyDown(target, { key, ...init });

    it("opens the destination the person may open", async () => {
        renderPalette(owner);
        await screen.findByText("Page");
        await waitFor(() => {
            press("g");
            press("c");
            expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/compute");
        });
        press("g");
        press("P");
        expect(mocks.push).toHaveBeenLastCalledWith("/projects");
    });

    it("does nothing for a destination the person may not open, while typing, or after a pause", async () => {
        const now = vi.spyOn(Date, "now");
        renderPalette(member);
        await waitFor(() => {
            press("g");
            press("p");
            expect(mocks.push).toHaveBeenCalledOnce();
        });
        mocks.push.mockClear();
        press("g");
        press("c");

        const field = document.createElement("input");
        document.body.append(field);
        press("g", field);
        press("p", field);
        field.remove();

        now.mockReturnValue(1_000);
        press("g");
        now.mockReturnValue(3_000);
        press("p");

        press("p");
        expect(mocks.push).not.toHaveBeenCalled();
        now.mockRestore();
    });

    it("works by the key's place on a non-Latin layout, and not with Shift or a held key", async () => {
        renderPalette(owner);
        await waitFor(() => {
            press("п", document.body, { code: "KeyG" });
            press("з", document.body, { code: "KeyP" });
            expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/projects");
        });
        mocks.push.mockClear();
        press("G", document.body, { shiftKey: true });
        press("p");
        press("g");
        press("p", document.body, { repeat: true });
        expect(mocks.push).not.toHaveBeenCalled();
    });

    it("does nothing in a Select, open or closed", async () => {
        renderPalette(
            owner,
            () => resting,
            <Select defaultOpen>
                <SelectTrigger aria-label="Region">
                    <SelectValue placeholder="Region" />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="fra">Frankfurt</SelectItem>
                    <SelectItem value="par">Paris</SelectItem>
                </SelectContent>
            </Select>,
        );
        await screen.findByRole("listbox");
        // Wait for /me, which the shortcut reads; the open list then keeps G to itself.
        await waitFor(() => expect(document.querySelector('[role="listbox"][data-state="open"]')).toBeTruthy());
        await new Promise((resolve) => setTimeout(resolve, 50));
        press("g", screen.getByRole("listbox"));
        press("p", screen.getByRole("listbox"));
        press("g");
        press("p");
        expect(mocks.push).not.toHaveBeenCalled();

        fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
        const trigger = screen.getByRole("combobox", { name: "Region" });
        press("g", trigger);
        press("p", trigger);
        expect(mocks.push).not.toHaveBeenCalled();
        // Outside the Select, the shortcut works.
        press("g");
        press("p");
        expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/projects");
    });

    it("does nothing once letter shortcuts are off under Account, and the palette shows no keycaps", async () => {
        rememberPref("fp-letter-shortcuts", "off");
        renderPalette(owner);
        await open();
        const projects = await screen.findByRole("option", { name: "Projects" });
        expect(projects.getAttribute("aria-describedby")).toBeNull();
        fireEvent.keyDown(input(), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await new Promise((resolve) => setTimeout(resolve, 50));
        press("g");
        press("p");
        expect(mocks.push).not.toHaveBeenCalled();
    });

    it("keeps ⌘K out of text fields other than the palette's own", async () => {
        renderPalette(owner, () => resting, <input aria-label="Name" />);
        const field = screen.getByRole("textbox", { name: "Name" });
        fireEvent.keyDown(field, { key: "k", metaKey: true });
        expect(useCommandPalette.getState().isOpen).toBe(false);
        fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, repeat: true });
        expect(useCommandPalette.getState().isOpen).toBe(false);
        fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
        await screen.findByRole("combobox", { name: "Search or jump" });
        fireEvent.keyDown(input(), { key: "k", metaKey: true });
        expect(useCommandPalette.getState().isOpen).toBe(false);
    });

    it("does nothing while a dialog is open", async () => {
        renderPalette(owner);
        await open();
        await screen.findByRole("dialog");
        press("g");
        press("p");
        expect(mocks.push).not.toHaveBeenCalled();
    });
});
