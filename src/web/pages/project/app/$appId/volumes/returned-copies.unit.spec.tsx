import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Toaster } from "sonner";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { DOWNLOAD_OFFER_MS } from "@/shared/contracts/app/app-storage";
import type { ReturnedVolumeModel } from "@/shared/model/server-loss.model";
import { ReturnedCopies } from "./returned-copies";

const SHA = "c".repeat(64);
const copy = (patch: Partial<ReturnedVolumeModel> = {}): ReturnedVolumeModel => ({
    handle: "vol-old",
    mountPath: "/data",
    serverName: "server-a",
    sizeBytes: 1024 ** 3,
    createdAt: new Date("2026-12-07T15:00:00Z"),
    returnedAt: new Date("2026-12-07T16:00:00Z"),
    sha256: SHA,
    expiresAt: new Date("2026-12-14T16:00:00Z"),
    ...patch,
});

let api = createTestApi();

function show(copies: ReturnedVolumeModel[]) {
    api.answer(appContracts.listReturnedVolumes, () => copies);
    return render(<ReturnedCopies appId="app-1" />, { wrapper: api.wrapper });
}

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.getPreparedDownload, { state: "READY", receivedBytes: 5, error: null });
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

it("offers a returned copy's image for download with its SHA-256, behind a link once the Server read it", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const download = vi.fn(() => ({ ticket: "ticket-1" }));
    api.answer(appContracts.downloadReturnedVolume, download);
    show([copy()]);

    expect(await screen.findByText(`SHA-256 ${SHA}`)).toBeTruthy();
    expect(screen.getByText("On its Server")).toBeTruthy();
    const setApart = screen.getByTitle("7 Dec 2026, 15:00 UTC");
    expect(setApart.parentElement?.textContent).toMatch(/set apart .+ · deleted 14 Dec 2026, 16:00 UTC$/);
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    const file = await screen.findByRole("link", { name: "Save file" });
    expect(file.getAttribute("href")).toBe("/api/volume-data-download?ticket=ticket-1");
    // What Fastploy says instead of a file shows in a tab of its own, and the page stays.
    expect(file.getAttribute("target")).toBe("_blank");
    expect(opened).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledWith(expect.objectContaining({ params: { handle: "vol-old" } }));
});

it("follows the preparation by short requests, through one Fastploy did not answer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const answers = [
        { state: "PREPARING", receivedBytes: 0, error: null },
        new ApiProblem(502, { title: "Bad Gateway" }),
        { state: "PREPARING", receivedBytes: 85 * 1024 ** 2, error: null },
    ];
    const progress = vi.fn((_asked: unknown) => answers.shift() ?? { state: "READY", receivedBytes: 9, error: null });
    api.answer(appContracts.downloadReturnedVolume, () => ({ ticket: "ticket-1" }));
    api.answer(appContracts.getPreparedDownload, progress);
    show([copy()]);
    fireEvent.click(await screen.findByRole("button", { name: "Download" }));
    expect(await screen.findByRole("button", { name: "Preparing…" })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect((await screen.findByRole("button", { name: "Preparing… 85 MB" })).hasAttribute("disabled")).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(await screen.findByRole("link", { name: "Save file" })).toBeTruthy();
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ query: { ticket: "ticket-1" } }));
});

it("says in Fastploy's own words why a preparation failed, and offers Download again", async () => {
    const words = "The connection to the Server broke before all files arrived.";
    api.answer(appContracts.downloadReturnedVolume, () => ({ ticket: "ticket-1" }));
    api.answer(appContracts.getPreparedDownload, { state: "FAILED", receivedBytes: 0, error: words });
    show([copy()]);
    render(<Toaster />);
    fireEvent.click(await screen.findByRole("button", { name: "Download" }));
    expect(await screen.findByText(words)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Download" }) as HTMLButtonElement).disabled).toBe(false);
});

it("offers Download again once the file's ticket expired", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    api.answer(appContracts.downloadReturnedVolume, () => ({ ticket: "ticket-1" }));
    show([copy()]);
    fireEvent.click(await screen.findByRole("button", { name: "Download" }));
    await screen.findByRole("link", { name: "Save file" });
    act(() => void vi.advanceTimersByTime(DOWNLOAD_OFFER_MS));
    expect(screen.queryByRole("link", { name: "Save file" })).toBeNull();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
});

it("offers Download again after the copy could not be read", async () => {
    let refused = true;
    api.answer(appContracts.downloadReturnedVolume, () =>
        refused ? new ApiProblem(409, { title: "The Server went away." }) : { ticket: "ticket-2" },
    );
    show([copy()]);
    const download = await screen.findByRole("button", { name: "Download" });
    fireEvent.click(download);
    await waitFor(() => expect(api.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect((download as HTMLButtonElement).disabled).toBe(false));
    refused = false;
    fireEvent.click(download);
    expect((await screen.findByRole("link", { name: "Save file" })).getAttribute("href")).toContain("ticket-2");
});

it("offers no download while the copy's Server is away", async () => {
    show([copy({ returnedAt: null, sha256: null, expiresAt: null })]);
    expect(await screen.findByText("Server away")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
});

it("shows nothing without a copy", async () => {
    const { container } = show([]);
    await waitFor(() => expect(api.calls).toHaveLength(1));
    await waitFor(() => expect(api.queryClient.isFetching()).toBe(0));
    expect(container.textContent).toBe("");
});
