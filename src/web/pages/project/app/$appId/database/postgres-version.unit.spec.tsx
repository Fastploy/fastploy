import { act, cleanup, fireEvent, render as renderUi, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { PostgresUpgradeStatus } from "@/shared/model/postgres-database.model";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import PostgresVersion from "./postgres-version";

vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run() },
}));

let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: settingsWrapper(api) });
const confirm = vi.fn();
const upgrade = vi.fn();
const undo = vi.fn();

const app = createTestApp({ id: "db-1", name: "Shop DB", appType: "POSTGRES", postgresMajor: 18 });
const on18: NonNullable<PostgresUpgradeStatus> = {
    major: 18,
    version: "18.3",
    next: { major: 19, version: "19.0" },
    latest: null,
    undo: null,
};
const latest = (overrides: Partial<NonNullable<NonNullable<PostgresUpgradeStatus>["latest"]>>) => ({
    id: "upgrade-1",
    kind: "UPGRADE" as const,
    fromMajor: 18,
    toMajor: 19,
    status: "RUNNING" as const,
    phase: "STOPPING" as const,
    error: null,
    createdAt: new Date("2026-12-08T10:00:00Z"),
    finishedAt: null,
    ...overrides,
});

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.getPostgresUpgrade, on18);
    api.answer(appContracts.upgradePostgres, ({ params, body }) => upgrade(params.appId, body));
    api.answer(appContracts.undoPostgresUpgrade, ({ params }) => undo(params.appId));
    useConfirmDialog.setState({ openConfirmDialog: confirm } as never);
    upgrade.mockReturnValue(undefined);
    undo.mockReturnValue(undefined);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("shows the version and upgrades to the next major once confirmed", async () => {
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<PostgresVersion app={app} readonly={false} />);
    expect(await screen.findByText("PostgreSQL 18.3")).toBeTruthy();
    expect(screen.getByText("PostgreSQL 19.0 is available.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Upgrade to PostgreSQL 19" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toMatchObject({
        title: "Upgrade Shop DB to PostgreSQL 19?",
        okButton: "Upgrade to PostgreSQL 19",
    });
    expect(confirm.mock.calls[0][0].description).toContain("Undo upgrade brings it back on PostgreSQL 18 for 7 days");
    expect(upgrade).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Upgrade to PostgreSQL 19" }));
    await waitFor(() => expect(upgrade).toHaveBeenCalledWith("db-1", { major: 19 }));
});

it("shows the step of an upgrade that runs, with nothing to press", async () => {
    api.answer(appContracts.getPostgresUpgrade, { ...on18, latest: latest({ phase: "UPGRADING" }) });
    render(<PostgresVersion app={app} readonly={false} />);
    expect(await screen.findByText("Upgrading to PostgreSQL 19: upgrading the data…")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
});

it("says why a step of an upgrade that runs waits, without the Agent's own words", async () => {
    const error = "Server web-1 is still deleting Volumes to make room for the database's copy.\na Volume does not fit";
    api.answer(appContracts.getPostgresUpgrade, { ...on18, latest: latest({ phase: "CLONING", error }) });
    render(<PostgresVersion app={app} readonly={false} />);
    expect(
        await screen.findByText(
            "Upgrading to PostgreSQL 19: Server web-1 is still deleting Volumes to make room for the database's copy.",
        ),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
});

it("says why the last upgrade failed and offers it again", async () => {
    const error =
        "The upgrade failed: could not load library postgis-3. The database runs PostgreSQL 18 again, as it was.";
    api.answer(appContracts.getPostgresUpgrade, {
        ...on18,
        latest: latest({ status: "FAILED", phase: "UPGRADING", error, finishedAt: new Date() }),
    });
    render(<PostgresVersion app={app} readonly={false} />);
    expect((await screen.findByRole("alert")).textContent).toBe(error);
    expect(screen.getByRole("button", { name: "Upgrade to PostgreSQL 19" })).toBeTruthy();
});

it("undoes a completed upgrade after a warning that writes since are lost", async () => {
    confirm.mockResolvedValue(true);
    api.answer(appContracts.getPostgresUpgrade, {
        major: 19,
        version: "19.0",
        next: null,
        latest: latest({ status: "COMPLETED", phase: "SWAPPED", finishedAt: new Date() }),
        undo: { upgradeId: "upgrade-1", until: new Date("2026-12-15T10:00:00Z") },
    });
    render(<PostgresVersion app={{ ...app, postgresMajor: 19 }} readonly={false} />);
    expect(await screen.findByText("PostgreSQL 19.0")).toBeTruthy();
    expect(screen.getByText(/^Undo upgrade is possible until /)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Upgrade to/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Undo upgrade" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith("db-1"));
    expect(confirm.mock.calls[0][0]).toMatchObject({
        title: "Undo the upgrade of Shop DB?",
        okButton: "Undo upgrade",
        destructive: true,
    });
    expect(confirm.mock.calls[0][0].description).toContain("Everything written since the upgrade is lost.");
});

it("shows a database that never ran on its version alone, with no upgrade and no claim to be the newest", async () => {
    api.answer(appContracts.getPostgresUpgrade, { ...on18, next: null });
    render(<PostgresVersion app={app} readonly={false} />);
    expect(await screen.findByText("PostgreSQL 18.3")).toBeTruthy();
    expect(screen.queryByText(/newest|available/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
});

it("says a database on the newest major is on the newest version", async () => {
    api.answer(appContracts.getPostgresUpgrade, { ...on18, major: 19, version: "19.0", next: null });
    render(<PostgresVersion app={{ ...app, postgresMajor: 19 }} readonly={false} />);
    expect(await screen.findByText("The newest PostgreSQL version Fastploy runs.")).toBeTruthy();
});

it("offers nothing to people who can only read the database", async () => {
    render(<PostgresVersion app={app} readonly />);
    expect(await screen.findByText("PostgreSQL 18.3")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
});

it("shows nothing for a database that isn't Fastploy's PostgreSQL", async () => {
    api.answer(appContracts.getPostgresUpgrade, null);
    const { container } = render(<PostgresVersion app={app} readonly={false} />);
    await waitFor(() => expect(api.calls).toHaveLength(1));
    await waitFor(() => expect(container.textContent).toBe(""));
});

it("keeps the version on screen when a later read fails, and asks again for one it never read", async () => {
    render(<PostgresVersion app={app} readonly={false} />);
    expect(await screen.findByRole("button", { name: /Upgrade to PostgreSQL 19/ })).toBeTruthy();
    api.answer(appContracts.getPostgresUpgrade, new ApiProblem(500, {}));
    await act(async () => api.queryClient.invalidateQueries());
    expect(screen.getByRole("button", { name: /Upgrade to PostgreSQL 19/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    api.queryClient.clear();
    render(<PostgresVersion app={app} readonly={false} />);
    const retry = await screen.findByRole("button", { name: "Try again" });
    api.answer(appContracts.getPostgresUpgrade, on18);
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: /Upgrade to PostgreSQL 19/ })).toBeTruthy();
});
