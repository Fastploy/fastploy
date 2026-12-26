import { act, cleanup, fireEvent, render as renderUi, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { DatabaseUpgradeStatus } from "@/shared/model/database-upgrade.model";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import DatabaseVersion from "./database-version";

vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run() },
}));

let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: settingsWrapper(api) });
const confirm = vi.fn();
const upgrade = vi.fn();
const undo = vi.fn();

const app = createTestApp({ id: "db-1", name: "Shop DB", appType: "POSTGRES", postgresMajor: 18 });
const on18: NonNullable<DatabaseUpgradeStatus> = {
    version: "18.3",
    next: { version: "19", release: "19.0" },
    blocked: null,
    newest: false,
    latest: null,
    undo: null,
};
const latest = (overrides: Partial<NonNullable<NonNullable<DatabaseUpgradeStatus>["latest"]>>) => ({
    id: "upgrade-1",
    kind: "UPGRADE" as const,
    fromVersion: "18",
    toVersion: "19",
    status: "RUNNING" as const,
    phase: "STOPPING" as const,
    error: null,
    createdAt: new Date("2026-12-08T10:00:00Z"),
    finishedAt: null,
    ...overrides,
});

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.getDatabaseUpgrade, on18);
    api.answer(appContracts.upgradeDatabase, ({ params, body }) => upgrade(params.appId, body));
    api.answer(appContracts.undoDatabaseUpgrade, ({ params }) => undo(params.appId));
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
    render(<DatabaseVersion app={app} readonly={false} />);
    expect(await screen.findByText("PostgreSQL 18.3")).toBeTruthy();
    expect(screen.getByText("Update available: PostgreSQL 19.0.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Upgrade to PostgreSQL 19" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toMatchObject({
        title: "Upgrade Shop DB to PostgreSQL 19?",
        okButton: "Upgrade to PostgreSQL 19",
    });
    expect(confirm.mock.calls[0][0].description).toContain("Undo upgrade brings it back on PostgreSQL 18 for 7 days");
    expect(upgrade).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Upgrade to PostgreSQL 19" }));
    await waitFor(() => expect(upgrade).toHaveBeenCalledWith("db-1", { version: "19" }));
});

it("shows the step of an upgrade that runs, with nothing to press", async () => {
    api.answer(appContracts.getDatabaseUpgrade, { ...on18, latest: latest({ phase: "UPGRADING" }) });
    render(<DatabaseVersion app={app} readonly={false} />);
    expect(await screen.findByText("Upgrading to PostgreSQL 19: upgrading the data…")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
});

it("says why a step of an upgrade that runs waits, without the Agent's own words", async () => {
    const error = "Server web-1 is still deleting Volumes to make room for the database's copy.\na Volume does not fit";
    api.answer(appContracts.getDatabaseUpgrade, { ...on18, latest: latest({ phase: "CLONING", error }) });
    render(<DatabaseVersion app={app} readonly={false} />);
    expect(
        await screen.findByText(
            "Upgrading to PostgreSQL 19: Server web-1 is still deleting Volumes to make room for the database's copy.",
        ),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
});

it("says why the last upgrade failed and offers it again", async () => {
    const error =
        "The upgrade failed: could not load library postgis-3. The database goes back to PostgreSQL 18, as it was.";
    api.answer(appContracts.getDatabaseUpgrade, {
        ...on18,
        latest: latest({ status: "FAILED", phase: "UPGRADING", error, finishedAt: new Date() }),
    });
    render(<DatabaseVersion app={app} readonly={false} />);
    expect((await screen.findByRole("alert")).textContent).toBe(error);
    expect(screen.getByRole("button", { name: "Upgrade to PostgreSQL 19" })).toBeTruthy();
});

it("undoes a completed upgrade after a warning that writes since are lost", async () => {
    confirm.mockResolvedValue(true);
    api.answer(appContracts.getDatabaseUpgrade, {
        version: "19.0",
        next: null,
        blocked: null,
        newest: true,
        latest: latest({ status: "COMPLETED", phase: "SWAPPED", finishedAt: new Date() }),
        undo: { version: "18", until: new Date("2026-12-15T10:00:00Z") },
    });
    render(<DatabaseVersion app={{ ...app, postgresMajor: 19 }} readonly={false} />);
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
    api.answer(appContracts.getDatabaseUpgrade, { ...on18, next: null });
    render(<DatabaseVersion app={app} readonly={false} />);
    expect(await screen.findByText("PostgreSQL 18.3")).toBeTruthy();
    expect(screen.queryByText(/newest|available/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
});

it("says a database on the newest major is on the newest version", async () => {
    api.answer(appContracts.getDatabaseUpgrade, { ...on18, version: "19.0", next: null, newest: true });
    render(<DatabaseVersion app={{ ...app, postgresMajor: 19 }} readonly={false} />);
    expect(await screen.findByText("The newest PostgreSQL version Fastploy runs.")).toBeTruthy();
});

it("offers nothing to people who can only read the database", async () => {
    render(<DatabaseVersion app={app} readonly />);
    expect(await screen.findByText("PostgreSQL 18.3")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
});

it("shows nothing for a database whose image does not say its version", async () => {
    api.answer(appContracts.getDatabaseUpgrade, null);
    const { container } = render(<DatabaseVersion app={app} readonly={false} />);
    await waitFor(() => expect(api.calls).toHaveLength(1));
    await waitFor(() => expect(container.textContent).toBe(""));
});

it("keeps the version on screen when a later read fails, and asks again for one it never read", async () => {
    render(<DatabaseVersion app={app} readonly={false} />);
    expect(await screen.findByRole("button", { name: /Upgrade to PostgreSQL 19/ })).toBeTruthy();
    api.answer(appContracts.getDatabaseUpgrade, new ApiProblem(500, {}));
    await act(async () => api.queryClient.invalidateQueries());
    expect(screen.getByRole("button", { name: /Upgrade to PostgreSQL 19/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    api.queryClient.clear();
    render(<DatabaseVersion app={app} readonly={false} />);
    const retry = await screen.findByRole("button", { name: "Try again" });
    api.answer(appContracts.getDatabaseUpgrade, on18);
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: /Upgrade to PostgreSQL 19/ })).toBeTruthy();
});

describe("an engine that takes over its data as it starts", () => {
    const shop = createTestApp({ id: "db-2", name: "Shop", appType: "MYSQL", containerImageSource: "mysql:9.7.4" });
    const on974: NonNullable<DatabaseUpgradeStatus> = {
        version: "9.7.4",
        next: { version: "9.7.4.1", release: "9.7.4.1" },
        blocked: null,
        newest: false,
        latest: null,
        undo: null,
    };

    it("says what to do first instead of offering an update that would be refused", async () => {
        api.answer(appContracts.getDatabaseUpgrade, { ...on974, blocked: "Start the database first." });
        render(<DatabaseVersion app={shop} readonly={false} />);
        expect(await screen.findByText("Update available: MySQL 9.7.4.1. Start the database first.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Update to/ })).toBeNull();
    });

    it("names the release available and updates to it once confirmed", async () => {
        confirm.mockResolvedValue(true);
        api.answer(appContracts.getDatabaseUpgrade, on974);
        render(<DatabaseVersion app={shop} readonly={false} />);
        expect(await screen.findByText("MySQL 9.7.4")).toBeTruthy();
        expect(screen.getByText("Update available: MySQL 9.7.4.1.")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Update to MySQL 9.7.4.1" }));
        await waitFor(() => expect(upgrade).toHaveBeenCalledWith("db-2", { version: "9.7.4.1" }));
        expect(confirm.mock.calls[0][0]).toMatchObject({
            title: "Update Shop to MySQL 9.7.4.1?",
            description:
                "The database stops for a few minutes and starts again on MySQL 9.7.4.1, with its data. Fastploy saves it first: Undo update brings it back on MySQL 9.7.4 for 7 days. If the update fails, the database goes back to MySQL 9.7.4, as it was.",
        });
    });

    it("warns that a new series may drop what Apps use", async () => {
        confirm.mockResolvedValue(false);
        api.answer(appContracts.getDatabaseUpgrade, { ...on974, version: "8.4.13.1" });
        render(<DatabaseVersion app={shop} readonly={false} />);
        fireEvent.click(await screen.findByRole("button", { name: "Update to MySQL 9.7.4.1" }));
        await waitFor(() => expect(confirm).toHaveBeenCalled());
        expect(confirm.mock.calls[0][0].description).toContain(
            "MySQL 9.7 is a new series that may drop what your Apps use: check its release notes first.",
        );
        expect(upgrade).not.toHaveBeenCalled();
    });

    it("says it is starting, then offers Undo", async () => {
        const update = latest({ fromVersion: "9.7.4", toVersion: "9.7.4.1", phase: "STARTING" });
        api.answer(appContracts.getDatabaseUpgrade, { ...on974, latest: update });
        render(<DatabaseVersion app={shop} readonly={false} />);
        expect(await screen.findByText("Updating to MySQL 9.7.4.1: starting the database…")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();

        api.answer(appContracts.getDatabaseUpgrade, {
            version: "9.7.4.1",
            next: null,
            blocked: null,
            newest: true,
            latest: { ...update, status: "COMPLETED", phase: "SWAPPED", finishedAt: new Date() },
            undo: { version: "9.7.4", until: new Date("2026-12-15T10:00:00Z") },
        });
        await act(async () => api.queryClient.invalidateQueries());
        expect(await screen.findByRole("button", { name: "Undo update" })).toBeTruthy();
        expect(screen.getByText("The newest MySQL version Fastploy runs.")).toBeTruthy();
        expect(screen.getByText(/^Undo update is possible until /)).toBeTruthy();
    });
});
