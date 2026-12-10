import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
    window: null,
    targets: [],
    recovery: null,
};
const recovery = (patch: Partial<NonNullable<ServerLossModel["recovery"]>> = {}) => ({
    id: "recovery-1",
    kind: "AUTOMATIC" as const,
    phase: "COMPLETED" as const,
    error: null,
    lostAt,
    lostServerName: "server-a",
    targetServerName: "server-b",
    dataUpTo: new Date("2026-12-07T14:04:10Z"),
    lastCommitAt: new Date("2026-12-07T14:02:11Z"),
    lastCommit: "Data up to 7 Dec 2026, 14:02:11 UTC; writes after it never reached the archive.",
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
});
afterEach(cleanup);

it("offers Restore on another Server once the loss is confirmed", async () => {
    show({ ...none, lostServer: { id: "server-a", name: "server-a", lostAt, back: false }, refusal: null });
    expect(await screen.findByText(/server-a was lost at/)).toBeTruthy();
    expect(screen.getByText(/never moves by itself/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore on another Server" })).toBeTruthy();
});

it("says a Continuous PostgreSQL database may be restored elsewhere by itself, above why it was not", async () => {
    show({
        ...none,
        lostServer: { id: "server-a", name: "server-a", lostAt, back: false },
        refusal: null,
        volumes: [
            {
                id: "volume-1",
                appName: "shop",
                containerMountPath: "/var/lib/postgresql",
                source: "CONTINUOUS",
                backupAt: lostAt,
            },
        ],
        recovery: recovery({ phase: "FAILED", error: "The copy failed.", lastCommit: null, lastCommitAt: null }),
    });
    expect(
        await screen.findByText(
            /Fastploy restores it on another Server by itself only once the other Servers confirm server-a is gone/,
        ),
    ).toBeTruthy();
    expect(screen.queryByText(/never moves/)).toBeNull();
});

it("says why it cannot be restored yet, and offers nothing to a reader", async () => {
    const lostServer = { id: "server-a", name: "server-a", lostAt, back: false };
    show({ ...none, lostServer, refusal: "Fastploy has not confirmed it is gone yet." });
    expect(await screen.findByText("Fastploy has not confirmed it is gone yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
    cleanup();
    show({ ...none, lostServer, refusal: null }, true);
    expect(await screen.findByText(/server-a was lost at/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
});

it("states a relocated database's last replayed commit", async () => {
    show({ ...none, recovery: recovery() });
    expect(await screen.findByText("Automatic restore on another Server on server-b")).toBeTruthy();
    expect(
        screen.getByText(/Data up to 7 Dec 2026, 14:02:11 UTC; writes after it never reached the archive/),
    ).toBeTruthy();
});

it("shows every time of a restore in the person's zone", async () => {
    const { container } = show({ ...none, recovery: recovery() }, false, "Asia/Kolkata");
    expect(
        await screen.findByText("Data up to 7 Dec 2026, 19:32:11 GMT+5:30; writes after it never reached the archive."),
    ).toBeTruthy();
    expect(container.textContent).not.toContain("UTC");
});

it("says why a database was not relocated, and offers the restore", async () => {
    const error = "Fastploy did not restore it on another Server by itself: its archive lagged.";
    show({
        ...none,
        lostServer: { id: "server-a", name: "server-a", lostAt, back: false },
        refusal: null,
        recovery: recovery({ phase: "FAILED", error, targetServerName: null, lastCommit: null, lastCommitAt: null }),
    });
    expect(await screen.findByText(error)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore on another Server" })).toBeTruthy();
});

it("shows nothing while the Server is connected and no restore happened", async () => {
    const { container } = show(none);
    await waitFor(() => expect(api.calls).toHaveLength(1));
    await waitFor(() => expect(api.queryClient.isFetching()).toBe(0));
    expect(container.textContent).toBe("");
});
