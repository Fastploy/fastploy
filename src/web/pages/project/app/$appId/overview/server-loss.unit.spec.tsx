import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { ServerLossModel } from "@/shared/model/server-loss.model";
import { TimeZoneContext } from "@/web/lib/hooks/use-date-format";
import { ServerLoss } from "./server-loss";

const lostAt = new Date("2026-12-07T14:05:00Z");
const none: ServerLossModel = {
    lostServer: null,
    refusal: "Its Server is connected.",
    apps: [],
    volumes: [],
    dataUpTo: null,
    lastCommitAt: null,
    window: null,
    targets: [],
    recovery: null,
};
const recovery = (patch: Partial<NonNullable<ServerLossModel["recovery"]>> = {}) => ({
    id: "recovery-1",
    kind: "AUTOMATIC" as const,
    phase: "COMPLETED" as const,
    error: null,
    swapped: true,
    lostAt,
    lostServerName: "server-a",
    targetServerName: "server-b",
    dataUpTo: new Date("2026-12-07T14:04:10Z"),
    lastCommitAt: new Date("2026-12-07T14:02:11Z"),
    completeUntil: new Date("2026-12-07T14:02:11Z"),
    lastCommit: "Data up to 7 Dec 2026, 14:02:11 UTC; its Backups could not restore the writes after it.",
    createdAt: new Date(),
    finishedAt: new Date(),
    ...patch,
});

let api = createTestApi();

function show(loss: ServerLossModel, readonly = false, timeZone = "UTC") {
    api.answer(appContracts.getServerLoss, () => loss);
    return render(
        <TimeZoneContext value={{ choice: "local", localZone: timeZone, timeZone, choose: vi.fn() }}>
            <ServerLoss appId="app-1" appName="shop" readonly={readonly} />
        </TimeZoneContext>,
        { wrapper: api.wrapper },
    );
}

beforeEach(() => {
    api = createTestApi();
    localStorage.clear();
});
afterEach(cleanup);

/** A restore that failed before its swap replayed no commit anyone uses. */
const beforeSwap = {
    phase: "FAILED",
    swapped: false,
    lastCommit: null,
    lastCommitAt: null,
    completeUntil: null,
} as const;

it("offers Restore on another Server once the loss is confirmed", async () => {
    show({ ...none, lostServer: { id: "server-a", name: "server-a", lostAt }, refusal: null });
    expect(await screen.findByText(/server-a was lost at/)).toBeTruthy();
    expect(screen.getByText(/never moves by itself/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore on another Server" })).toBeTruthy();
});

it("says a Continuous PostgreSQL database may be restored elsewhere by itself, above why it was not", async () => {
    show({
        ...none,
        lostServer: { id: "server-a", name: "server-a", lostAt },
        refusal: null,
        volumes: [
            {
                id: "volume-1",
                appName: "shop",
                containerMountPath: "/var/lib/postgresql",
                source: "CONTINUOUS",
                backupAt: lostAt,
                enlarged: null,
            },
        ],
        recovery: recovery({ ...beforeSwap, error: "The copy failed." }),
    });
    expect(
        await screen.findByText(
            /Fastploy restores it on another Server by itself only once the other Servers confirm server-a is gone/,
        ),
    ).toBeTruthy();
    expect(screen.queryByText(/never moves/)).toBeNull();
});

it("says why it cannot be restored yet, and offers nothing to a reader", async () => {
    const lostServer = { id: "server-a", name: "server-a", lostAt };
    show({ ...none, lostServer, refusal: "Fastploy has not confirmed it is gone yet." });
    expect(await screen.findByText("Fastploy has not confirmed it is gone yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
    cleanup();
    show({ ...none, lostServer, refusal: null }, true);
    expect(await screen.findByText(/server-a was lost at/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
});

it("states a relocated database's last replayed commit, and not the estimate it started with", async () => {
    show({ ...none, recovery: recovery() });
    expect(await screen.findByText("Automatic restore on another Server on server-b")).toBeTruthy();
    expect(
        screen.getByText(/Data up to 7 Dec 2026, 14:02:11 UTC; its Backups could not restore the writes after it/),
    ).toBeTruthy();
    expect(screen.queryByText(/The restored data reaches/)).toBeNull();
});

it("lets the person dismiss an ended restore, which stays dismissed when the App opens again", async () => {
    show({ ...none, recovery: recovery() });
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Automatic restore on another Server on server-b")).toBeNull();
    cleanup();
    api = createTestApi();
    show({ ...none, lostServer: { id: "server-a", name: "server-a", lostAt }, refusal: null, recovery: recovery() });
    expect(await screen.findByText(/server-a was lost at/)).toBeTruthy();
    expect(screen.queryByText(/Automatic restore on another Server/)).toBeNull();
    // The next restore is another notice, so it shows.
    cleanup();
    show({ ...none, recovery: recovery({ id: "recovery-2" }) });
    expect(await screen.findByText("Automatic restore on another Server on server-b")).toBeTruthy();
});

it("offers no Dismiss while a restore is under way", async () => {
    show({
        ...none,
        recovery: recovery({ phase: "RESTORING", lastCommit: null, lastCommitAt: null, completeUntil: null }),
    });
    expect(await screen.findByText(/The restored data reaches/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
});

it("states the data a restore expects while it replays", async () => {
    show({
        ...none,
        recovery: recovery({ phase: "RESTORING", lastCommit: null, lastCommitAt: null, completeUntil: null }),
    });
    expect(await screen.findByText(/The restored data reaches 7 Dec 2026, 14:04:10 UTC\./)).toBeTruthy();
});

it("states apart until when an idle database's data is whole and when its last commit was made", async () => {
    show({ ...none, recovery: recovery({ lastCommitAt: new Date("2026-12-07T13:05:00Z") }) });
    expect(
        await screen.findByText(
            "Data up to 7 Dec 2026, 14:02:11 UTC; its Backups could not restore the writes after it. Its last commit was made at 7 Dec 2026, 13:05:00 UTC.",
        ),
    ).toBeTruthy();
});

it("shows every time of a restore in the person's zone", async () => {
    const { container } = show({ ...none, recovery: recovery() }, false, "Asia/Kolkata");
    expect(
        await screen.findByText(
            "Data up to 7 Dec 2026, 19:32:11 GMT+5:30; its Backups could not restore the writes after it.",
        ),
    ).toBeTruthy();
    expect(container.textContent).not.toContain("UTC");
});

it("says why a database was not relocated, and offers the restore", async () => {
    const error = "Fastploy did not restore it on another Server by itself: its archive lagged.";
    show({
        ...none,
        lostServer: { id: "server-a", name: "server-a", lostAt },
        refusal: null,
        recovery: recovery({ ...beforeSwap, error, targetServerName: null }),
    });
    expect(await screen.findByText(error)).toBeTruthy();
    expect(screen.queryByText(/The restored data reaches/)).toBeNull();
    expect(screen.getByText("Its data stayed on server-a, where it runs again once server-a is back.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore on another Server" })).toBeTruthy();
});

it("says a failed restore left the App on its Server, which is back, and offers no other", async () => {
    show({ ...none, recovery: recovery({ ...beforeSwap, error: "The restore failed." }) });
    expect(await screen.findByText("Its data stayed on server-a, where it runs again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
});

it("says nothing of the lost Server's data when a restore failed after its swap", async () => {
    show({ ...none, recovery: recovery({ phase: "FAILED", error: "Its Backup did not restore into it." }) });
    expect(await screen.findByText("Its Backup did not restore into it.")).toBeTruthy();
    expect(screen.getByText(/Data up to 7 Dec 2026, 14:02:11 UTC/)).toBeTruthy();
    expect(screen.queryByText(/Its data stayed on/)).toBeNull();
});

it("shows nothing while the Server is connected and no restore happened", async () => {
    const { container } = show(none);
    await waitFor(() => expect(api.calls).toHaveLength(1));
    await waitFor(() => expect(api.queryClient.isFetching()).toBe(0));
    expect(container.textContent).toBe("");
});
