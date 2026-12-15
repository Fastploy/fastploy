import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import { domainContracts } from "@/shared/contracts/app/domains";

const mocks = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn() }, assign: vi.fn() }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

import { AddFromCloudflare } from "./add-from-cloudflare-dialog";

let api: ReturnType<typeof createTestApi>;
const zones = [
    { name: "blog.example", account: "Acme", added: false },
    { name: "example.com", account: "Acme", added: true },
    { name: "shop.example", account: "Shop", added: false },
];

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
    api.answer(domainContracts.listCloudflareZones, []);
    const dialog = await openDialog();
    expect(await dialog.findByText("Your connected Cloudflare accounts have no active domains.")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Add all" }).hasAttribute("disabled")).toBe(true);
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
