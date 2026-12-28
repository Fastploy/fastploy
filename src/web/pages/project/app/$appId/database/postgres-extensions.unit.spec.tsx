import { cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import PostgresExtensions from "./postgres-extensions";

/** The fake routes answer `{ status, data }` or `{ status: "error", message }`. */
const getPostgresExtensions = vi.fn();
const installPostgresExtension = vi.fn();
const removePostgresExtension = vi.fn();

let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: settingsWrapper(api) });
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromAction: (action: () => Promise<unknown>) => action(),
        fromMutation: (mutation: () => Promise<unknown>) => mutation(),
    },
}));

const confirm = vi.fn();
const extension = (name: string, installedVersion?: string, comment = `${name} comment`) => ({
    name,
    defaultVersion: "1.0",
    installedVersion,
    schema: installedVersion ? "public" : undefined,
    comment,
});
beforeEach(() => {
    api = createTestApi();
    api.answer(
        appContracts.listPostgresExtensions,
        settingRoute((_body, appId) => getPostgresExtensions(appId)),
    );
    api.answer(appContracts.installPostgresExtension, ({ body, params }) =>
        settingRoute(() => installPostgresExtension(params.appId, (body as { name: string }).name))({ body, params }),
    );
    api.answer(appContracts.removePostgresExtension, ({ query, params, body }) =>
        settingRoute(() => removePostgresExtension(params.appId, query.name))({ body, params }),
    );
    useConfirmDialog.setState({ openConfirmDialog: confirm } as never);
    vi.mocked(getPostgresExtensions).mockResolvedValue({
        status: "success",
        data: [
            extension("cube", undefined, "data type for multidimensional cubes"),
            extension("pg_cron", "1.6"),
            extension("pg_trgm"),
            extension("vector", "0.8.1"),
        ],
    });
    vi.mocked(installPostgresExtension).mockResolvedValue({ status: "success" });
    vi.mocked(removePostgresExtension).mockResolvedValue({ status: "success" });
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const app = createTestApp({ id: "db-1", name: "Shop DB", appType: "POSTGRES" });
const rowTitles = async () => {
    await screen.findAllByRole("switch");
    return screen.getAllByRole("switch").map((control) => control.getAttribute("aria-label"));
};

it("lists installed first, then popular, then the rest, with versions and docs", async () => {
    render(<PostgresExtensions app={app} readonly={false} />);
    expect(await rowTitles()).toEqual(["Enable pg_cron", "Enable pgvector", "Enable pg_trgm", "Enable cube"]);
    const named = (group: string) =>
        within(screen.getByRole("group", { name: `${group} extensions` }))
            .getAllByRole("switch")
            .map((control) => control.getAttribute("aria-label"));
    expect(named("On")).toEqual(["Enable pg_cron", "Enable pgvector"]);
    expect(named("Popular")).toEqual(["Enable pg_trgm"]);
    expect(named("More")).toEqual(["Enable cube"]);
    expect(screen.getByText("Store AI embeddings and search them by similarity.")).toBeTruthy();
    expect(screen.getByText("data type for multidimensional cubes")).toBeTruthy();
    expect(screen.getByText("Version 0.8.1 · in public")).toBeTruthy();
    expect(screen.getByRole("link", { name: "pgvector documentation" }).getAttribute("href")).toBe(
        "https://github.com/pgvector/pgvector",
    );
});

it("searches names, labels, and the words people use", async () => {
    render(<PostgresExtensions app={app} readonly={false} />);
    await rowTitles();
    fireEvent.change(screen.getByLabelText("Search extensions"), { target: { value: "embedding" } });
    expect(screen.getAllByRole("switch").map((control) => control.getAttribute("aria-label"))).toEqual([
        "Enable pgvector",
    ]);
    fireEvent.change(screen.getByLabelText("Search extensions"), { target: { value: "nothing-like-this" } });
    expect(screen.getByText("No extensions match “nothing-like-this”")).toBeTruthy();
});

it("installs straight away and reloads the list", async () => {
    render(<PostgresExtensions app={app} readonly={false} />);
    await rowTitles();
    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_trgm" }));
    await waitFor(() => expect(installPostgresExtension).toHaveBeenCalledWith("db-1", "pg_trgm"));
    await waitFor(() => expect(getPostgresExtensions).toHaveBeenCalledTimes(2));
    expect(confirm).not.toHaveBeenCalled();
});

it("says before turning on an extension PostgreSQL preloads that the database restarts, and names its major", async () => {
    vi.mocked(getPostgresExtensions).mockResolvedValue({
        status: "success",
        data: [
            { name: "pg_cron", defaultVersion: "", comment: "", restarts: true },
            { name: "vector", defaultVersion: "", comment: "", restarts: false },
        ],
    });
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<PostgresExtensions app={{ ...app, postgresMajor: 19 }} readonly={false} />);
    await rowTitles();
    expect(screen.getByText(/PostgreSQL 19: each deploy runs its newest release/)).toBeTruthy();
    expect(screen.getByText("Turning it on restarts the database once")).toBeTruthy();
    expect(screen.getByText("Added to the database when turned on, without a restart")).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_cron" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toMatchObject({
        title: "Restart Shop DB to turn on pg_cron?",
        okButton: "Restart and turn on",
    });
    expect(installPostgresExtension).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_cron" }));
    await waitFor(() => expect(installPostgresExtension).toHaveBeenCalledWith("db-1", "pg_cron"));

    // pgvector mounts without a restart, so nothing asks.
    fireEvent.click(screen.getByRole("switch", { name: "Enable pgvector" }));
    await waitFor(() => expect(installPostgresExtension).toHaveBeenCalledWith("db-1", "vector"));
    expect(confirm).toHaveBeenCalledTimes(2);
});

it("asks before removing, with what this extension takes away", async () => {
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<PostgresExtensions app={app} readonly={false} />);
    await rowTitles();
    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_cron" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toMatchObject({ title: "Remove pg_cron?", destructive: true });
    expect(confirm.mock.calls[0][0].description).toContain("Removing pg_cron deletes every cron job.");
    expect(removePostgresExtension).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_cron" }));
    await waitFor(() => expect(removePostgresExtension).toHaveBeenCalledWith("db-1", "pg_cron"));
});

it("shows state without changes to readers, and retries a failed read", async () => {
    vi.mocked(getPostgresExtensions).mockResolvedValueOnce({
        status: "error",
        message: "Start Shop DB and try again.",
    });
    render(<PostgresExtensions app={app} readonly />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Start Shop DB and try again."));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await rowTitles();
    expect(screen.getAllByRole("switch").every((control) => control.hasAttribute("disabled"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Refresh extensions" }));
    await waitFor(() => expect(getPostgresExtensions).toHaveBeenCalledTimes(3));
});

it("marks the extensions fastploy.yaml lists, asks before removing one, and adds others at once", async () => {
    renderManaged(<PostgresExtensions app={app} readonly={false} />, ["extensions.vector", "replicas"], {
        wrapper: api.wrapper,
    });
    await rowTitles();
    expect(screen.getByText("Version 0.8.1 · in public")).toBeTruthy();
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_trgm" }));
    await waitFor(() => expect(installPostgresExtension).toHaveBeenCalledWith("db-1", "pg_trgm"));
    expect(screen.queryByRole("dialog")).toBeNull();
    confirm.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("switch", { name: "Enable pgvector" }));
    const dialog = await screen.findByRole("dialog", { name: "This setting is in fastploy.yaml" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(removePostgresExtension).not.toHaveBeenCalled();
});

it("chooses what a database starts with before its first deploy, asking nothing", async () => {
    const planned = (name: string, on: boolean) => ({ name, defaultVersion: "", comment: "", planned: on });
    vi.mocked(getPostgresExtensions).mockResolvedValue({
        status: "success",
        data: [planned("pg_cron", false), planned("vector", true)],
    });
    render(<PostgresExtensions app={{ ...app, postgresMajor: 19 }} readonly={false} />);
    await rowTitles();
    expect(screen.getByText("Choose what Shop DB starts with. You can change it any time.")).toBeTruthy();
    expect(screen.queryByText(/each deploy runs its newest release/)).toBeNull();
    expect(screen.queryByText(/restarts the database once/)).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Enable pg_cron" }));
    await waitFor(() => expect(installPostgresExtension).toHaveBeenCalledWith("db-1", "pg_cron"));
    await waitFor(() =>
        expect(screen.getByRole("switch", { name: "Enable pgvector" })).toHaveProperty("disabled", false),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Enable pgvector" }));
    await waitFor(() => expect(removePostgresExtension).toHaveBeenCalledWith("db-1", "vector"));
    expect(confirm).not.toHaveBeenCalled();
});

it("shows a chosen extension being added, and why one was not, and takes either back without asking", async () => {
    vi.mocked(getPostgresExtensions).mockResolvedValue({
        status: "success",
        data: [
            { ...extension("pg_trgm"), waiting: true },
            { ...extension("vector"), waiting: true, problem: "PostgreSQL refused: out of memory." },
        ],
    });
    render(<PostgresExtensions app={app} readonly={false} />);
    await rowTitles();
    expect(screen.getAllByRole("switch", { checked: true })).toHaveLength(2);
    expect(screen.getAllByText("Being added")).toHaveLength(1);
    expect(
        screen.getByText("Not added yet: PostgreSQL refused: out of memory. Fastploy tries again every minute."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Enable pgvector" }));
    await waitFor(() => expect(removePostgresExtension).toHaveBeenCalledWith("db-1", "vector"));
    expect(confirm).not.toHaveBeenCalled();
});

it("says when a database that runs its own image shows its extensions, and offers to start a stopped one", async () => {
    vi.mocked(getPostgresExtensions).mockResolvedValue({ status: "success", data: [] });
    render(<PostgresExtensions app={app} readonly={false} />);
    expect(await screen.findByText("No extensions yet")).toBeTruthy();
    cleanup();
    vi.mocked(getPostgresExtensions).mockClear();
    api.answer(appContracts.startApp, undefined);
    render(<PostgresExtensions app={{ ...app, desiredState: "STOPPED" }} readonly={false} />);
    expect(screen.getByText("Shop DB is stopped")).toBeTruthy();
    expect(getPostgresExtensions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.calls.some(({ contract }) => contract === appContracts.startApp)).toBe(true));
});
