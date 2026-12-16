import { cleanup, render } from "@testing-library/react";
import { AuditAction, ComputeStatusBadge, StateBadge } from "./operator-ui";

afterEach(cleanup);

it.each([
    ["user.suspend", "Suspend account"],
    ["organization.resume.completed", "Resume Organization (completed)"],
    ["user.restore.requested", "Restore account (requested)"],
    ["operator.step_up", "Confirm identity with 2FA"],
    ["compute.registry_update", "Compute · Registry update"],
    ["platform.invitation.revoke", "Platform · Invitation revoke"],
    ["maintenance.run.failed", "Maintenance · Run (failed)"],
    ["test", "Test"],
    ["platform.settings.runSystemBackupNow.completed", "Platform · Run system backup now (completed)"],
])("reads %s as %s and keeps the code on hover", (action, words) => {
    const { container } = render(<AuditAction action={action} />);
    const label = container.firstElementChild;
    expect(label?.textContent).toBe(words);
    expect(label?.getAttribute("title")).toBe(action);
});

it.each([
    ["PENDING", "Queued"],
    ["APPLIED", "Deployed"],
    ["SUPERSEDED", "Replaced"],
    ["ERROR", "Failed"],
    ["COMPLETED", "Done"],
    ["SUCCESS", "Done"],
    ["RUNNING", "Running"],
    ["SKIPPED", "Skipped"],
])("says %s as %s, the workspace's word for it", (status, word) => {
    const { container } = render(<StateBadge status={status} />);
    expect(container.textContent).toBe(word);
});

it("marks a running run as in progress, not as a healthy App", () => {
    const { container } = render(<StateBadge status="RUNNING" />);
    expect(container.innerHTML).toContain("text-accent-text");
});

it.each([
    ["READY", "Connected"],
    ["UNREACHABLE", "Needs attention"],
    ["DECOMMISSIONING", "Removing"],
    ["CONNECTING", "Setup pending"],
    ["SOMETHING_NEW", "Setup pending"],
])("names Compute %s as %s, like the Compute page", (status, word) => {
    const { container } = render(<ComputeStatusBadge status={status} />);
    expect(container.textContent).toBe(word);
});
