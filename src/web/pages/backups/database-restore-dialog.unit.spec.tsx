import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { DatabaseRestoreDialog } from "./database-restore-dialog";

const policy = {
    id: "policy-1",
    appId: "app-1",
    appName: "orders",
    databaseEngine: "POSTGRESQL",
    runs: [],
} as unknown as BackupPolicyRow;
const databases = [{ id: "app-1", name: "orders", place: "Shop / Production", engine: "POSTGRESQL", canSave: true }];
const backups = [
    { artifactId: "artifact-new", label: "Today" },
    { artifactId: "artifact-old", label: "Last week" },
];

beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

it("asks again before replacing data once the person picks another Backup", async () => {
    const onRestore = vi.fn();
    const dialog = (artifactId: string) => (
        <DatabaseRestoreDialog
            open
            target={{ policy, artifactId }}
            backups={backups}
            onBackupChange={vi.fn()}
            databases={databases}
            environments={[]}
            busy={false}
            onClose={vi.fn()}
            onRestore={onRestore}
            onRestoreNew={vi.fn()}
        />
    );
    const { rerender } = render(dialog("artifact-new"));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Restore into" }), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: /^orders/ }), { key: "Enter" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Replace all data in orders with this Backup" }));
    const replace = () => screen.getByRole<HTMLButtonElement>("button", { name: "Replace data" });
    expect(replace().disabled).toBe(false);

    rerender(dialog("artifact-old"));
    expect(replace().disabled).toBe(true);
    expect(screen.getByRole("checkbox", { name: /^Replace all data in orders/ }).getAttribute("data-state")).toBe(
        "unchecked",
    );
    fireEvent.click(replace());
    expect(onRestore).not.toHaveBeenCalled();
});

it("offers no database without a Database schedule that is on, and says what to turn on", async () => {
    const staging = { id: "app-2", name: "cart", place: "Shop / Staging", engine: "POSTGRESQL", canSave: false };
    render(
        <DatabaseRestoreDialog
            open
            target={{ policy, artifactId: "artifact-new" }}
            databases={[...databases, staging]}
            environments={[]}
            busy={false}
            onClose={vi.fn()}
            onRestore={vi.fn()}
            onRestoreNew={vi.fn()}
        />,
    );
    expect(screen.getByText(/add one or turn it on under its Backups/)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Restore into" }), { key: "ArrowDown" });
    const refused = await screen.findByRole("option", { name: /^cart.*needs a Database backup schedule/ });
    expect(refused.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("option", { name: /^orders/ }).getAttribute("aria-disabled")).toBeNull();
});
