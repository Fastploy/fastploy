import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { TimeZoneContext } from "@/web/lib/hooks/use-date-format";
import { PhysicalRestoreDialog } from "./physical-restore-dialog";

const target = {
    policy: { id: "policy-1", appId: "app-1", appName: "orders", runs: [] } as unknown as BackupPolicyRow,
    artifactId: "artifact-1",
};

/** The dialog in `timeZone`, confirmed and set to restore to `time` as its input holds it. */
async function pick(timeZone: string, time: string) {
    const onRestore = vi.fn();
    render(
        <TimeZoneContext value={{ choice: "local", localZone: timeZone, timeZone, choose: vi.fn() }}>
            <PhysicalRestoreDialog target={target} busy={false} onClose={vi.fn()} onRestore={onRestore} />
        </TimeZoneContext>,
    );
    confirmReplace();
    await restoreTo("A specific time");
    expect(screen.getByText(`Times are in ${timeZone}.`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Time"), { target: { value: time } });
    return onRestore;
}

async function restoreTo(option: string) {
    fireEvent.click(
        within(screen.getByRole("group", { name: "Restore to" })).getByRole("radio", {
            name: new RegExp(`^${option}`),
        }),
    );
}

const restoreButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Replace data" });
const confirmReplace = () =>
    fireEvent.click(screen.getByRole("checkbox", { name: "Replace all data in orders with this Backup" }));

beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

it("replaces the database's data only once the person confirms it for this Backup", () => {
    const onRestore = vi.fn();
    const dialog = (shown: typeof target) => (
        <PhysicalRestoreDialog target={shown} busy={false} onClose={vi.fn()} onRestore={onRestore} />
    );
    const { rerender } = render(dialog(target));
    expect(
        screen.getByText(
            "This deletes the data in orders and replaces it with the Backup. Fastploy saves a copy first, and Undo restore brings it back for up to 7 days, or less if its Server runs short of space.",
        ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore database" })).toBeNull();
    expect(restoreButton().disabled).toBe(true);

    confirmReplace();
    expect(restoreButton().disabled).toBe(false);

    // A yes for one Backup is no yes for another.
    rerender(dialog({ ...target, artifactId: "artifact-2" }));
    expect(restoreButton().disabled).toBe(true);
    fireEvent.click(restoreButton());
    expect(onRestore).not.toHaveBeenCalled();
});

it.each([
    ["UTC", "2026-12-07T14:05:09", "7 Dec 2026, 14:05:09 UTC", "2026-12-07T14:05:09.000Z"],
    ["Asia/Kolkata", "2026-12-07T14:05:09", "7 Dec 2026, 14:05:09 GMT+5:30", "2026-12-07T08:35:09.000Z"],
    ["Europe/Berlin", "2026-03-29T01:59", "29 Mar 2026, 01:59:00 GMT+1", "2026-03-29T00:59:00.000Z"],
    ["Europe/Berlin", "2026-03-29T03:00", "29 Mar 2026, 03:00:00 GMT+2", "2026-03-29T01:00:00.000Z"],
])("restores to the moment the clock in %s reads %s", async (timeZone, time, shown, instant) => {
    const onRestore = await pick(timeZone, time);
    expect(screen.getByText(`Restores to ${shown}.`)).toBeTruthy();
    fireEvent.click(restoreButton());
    expect(onRestore).toHaveBeenCalledWith(target, "POINT_IN_TIME", instant);
});

it("asks which of the two moments is meant when the clocks went back", async () => {
    const onRestore = await pick("Europe/Berlin", "2026-10-25T02:30");
    expect(restoreButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: "02:30 GMT+2" }));
    fireEvent.click(restoreButton());
    expect(onRestore).toHaveBeenLastCalledWith(target, "POINT_IN_TIME", "2026-10-25T00:30:00.000Z");

    fireEvent.click(screen.getByRole("radio", { name: "02:30 GMT+1" }));
    expect(screen.getByText("Restores to 25 Oct 2026, 02:30:00 GMT+1.")).toBeTruthy();
    fireEvent.click(restoreButton());
    expect(onRestore).toHaveBeenLastCalledWith(target, "POINT_IN_TIME", "2026-10-25T01:30:00.000Z");

    fireEvent.change(screen.getByLabelText("Time"), { target: { value: "2026-10-25T02:45" } });
    expect(restoreButton().disabled).toBe(true);
});

it("offers no latest data where the Backup can't restore it, and says why", async () => {
    const blocked = { ...target, latestBlockedReason: "Continuous backups of this database are paused." };
    render(<PhysicalRestoreDialog target={blocked} busy={false} onClose={vi.fn()} onRestore={vi.fn()} />);

    expect(screen.getByText(/^Continuous backups of this database are paused\. Choose a specific time/)).toBeTruthy();
    const latest = screen.getByRole<HTMLInputElement>("radio", { name: /^Latest backed-up data/ });
    expect(latest.disabled).toBe(true);
    // Neither the latest data nor every second can be offered while it is blocked.
    expect(screen.queryByText(/^Restorable up to/)).toBeNull();
    expect(screen.getByText("Not available now")).toBeTruthy();
    expect(screen.getByText("A time after this Backup that its archived changes reach")).toBeTruthy();
});

it("refuses a time the clocks skipped", async () => {
    const onRestore = await pick("Europe/Berlin", "2026-03-29T02:30");
    expect(screen.getByRole("alert").textContent).toBe("The clocks skipped this time. Choose another.");
    expect(restoreButton().disabled).toBe(true);
    fireEvent.click(restoreButton());
    expect(onRestore).not.toHaveBeenCalled();
});

it("sends no time when the person goes back to the latest data", async () => {
    const onRestore = await pick("UTC", "2026-12-07T14:05");
    await restoreTo("Latest backed-up data");
    fireEvent.click(restoreButton());
    expect(onRestore).toHaveBeenCalledWith(target, "LATEST", undefined);
});
