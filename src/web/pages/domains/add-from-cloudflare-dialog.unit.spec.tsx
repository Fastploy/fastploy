import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import { domainContracts } from "@/shared/contracts/app/domains";

const mocks = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn() }, assign: vi.fn() }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

import { AddFromCloudflare } from "./add-from-cloudflare-dialog";

let api: ReturnType<typeof createTestApi>;
const zones = {
    zones: [
        { name: "blog.example", account: "Acme", added: false, note: null },
        { name: "example.com", account: "Acme", added: true, note: null },
        { name: "mail.example", account: "Acme", added: false, note: "REPLACES_CHALLENGE" as const },
        { name: "other.example", account: "Acme", added: false, note: "OTHER_ORGANIZATION" as const },
        { name: "shop.example", account: "Shop", added: false, note: null },
    ],
    refused: [],
};

beforeEach(() => {
    api = createTestApi();
    api.answer(domainContracts.listCloudflareZones, zones);
    api.answer(domainContracts.addCloudflareZones, ({ body }) => ({
        added: (body as { names: string[] }).names.length - 1,
        failed: [{ name: "blog.example", message: "Cloudflare refused." }],
    }));
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

const added = () =>
    api.calls.filter(({ contract }) => contract === domainContracts.addCloudflareZones).map(({ body }) => body);

async function openDialog() {
    render(<AddFromCloudflare offer="add" />, { wrapper: api.wrapper });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add from Cloudflare" })));
    return within(screen.getByRole("dialog"));
}

it("lists every zone with its account, marks the ones added, and adds one", async () => {
    const dialog = await openDialog();
    expect(await dialog.findByText("blog.example")).toBeTruthy();
    expect(dialog.getByText("Shop")).toBeTruthy();
    expect(dialog.getByText("Added")).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "Add example.com" })).toBeNull();

    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Add shop.example" })));
    await waitFor(() => expect(added()).toEqual([{ names: ["shop.example"] }]));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("blog.example: Cloudflare refused."));
});

it("adds every zone not added yet at once", async () => {
    const dialog = await openDialog();
    await dialog.findByText("blog.example");
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Add all (2)" })));
    await waitFor(() => expect(added()).toEqual([{ names: ["blog.example", "shop.example"] }]));
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Domain added"));
    fireEvent.click(dialog.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("says when the accounts hold no domain", async () => {
    api.answer(domainContracts.listCloudflareZones, { zones: [], refused: [] });
    const dialog = await openDialog();
    expect(await dialog.findByText("Your connected Cloudflare accounts have no active domains.")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Add all" }).hasAttribute("disabled")).toBe(true);
});

it("adds a zone whose _acme-challenge someone else wrote only on its own, and never another Organization's", async () => {
    const dialog = await openDialog();
    expect(await dialog.findByText("Already has an _acme-challenge record — adding replaces it")).toBeTruthy();
    expect(dialog.getByText("Used by another organization")).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "Add other.example" })).toBeNull();
    // Add all leaves both out.
    expect(dialog.getByRole("button", { name: "Add all (2)" })).toBeTruthy();
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Add mail.example" })));
    await waitFor(() => expect(added()).toEqual([{ names: ["mail.example"] }]));
});

it("names a connection Cloudflare refused, whose zones are missing, and reconnects it", async () => {
    vi.stubGlobal("location", { ...window.location, assign: mocks.assign });
    api.answer(appContracts.startCloudflareConnect, { url: "https://dash.cloudflare.test/consent" });
    api.answer(domainContracts.listCloudflareZones, {
        zones: [],
        refused: [
            { accounts: ["Old login"], message: "Cloudflare no longer accepts this connection.", reconnect: true },
        ],
    });
    const dialog = await openDialog();
    expect(await dialog.findByRole("alert")).toHaveProperty(
        "textContent",
        expect.stringContaining("Old login: Cloudflare no longer accepts this connection."),
    );
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Reconnect" })));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
});

it("connects Cloudflare first, coming back to Domains", async () => {
    vi.stubGlobal("location", { ...window.location, assign: mocks.assign });
    api.answer(appContracts.startCloudflareConnect, { url: "https://dash.cloudflare.test/consent" });
    render(<AddFromCloudflare offer="connect" />, { wrapper: api.wrapper });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Connect Cloudflare" })));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
    expect(api.calls.find(({ contract }) => contract === appContracts.startCloudflareConnect)?.body).toEqual({
        returnTo: "/domains",
    });
});
