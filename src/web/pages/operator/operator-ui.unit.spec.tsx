import { cleanup, render } from "@testing-library/react";
import { AuditAction } from "./operator-ui";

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
