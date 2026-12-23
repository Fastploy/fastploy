import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ApiProblem } from "@/shared/api/problem";
import { OperatorQuery } from "./operator-query";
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

describe("OperatorQuery", () => {
    const refetch = vi.fn(async () => undefined);
    const show = (query: { data?: string; error?: unknown }) =>
        render(
            <OperatorQuery query={{ isError: Boolean(query.error), refetch, ...query } as never}>
                {(data: string) => <p>{data}</p>}
            </OperatorQuery>,
        );

    it("keeps what it read when a later read fails, and offers a first read that failed again", () => {
        show({ data: "42 Organizations", error: new ApiProblem(500, {}) });
        expect(screen.getByText("42 Organizations")).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
        cleanup();

        show({});
        expect(screen.getByRole("status", { name: "Loading" })).toBeTruthy();
        cleanup();

        show({ error: new ApiProblem(500, {}) });
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(refetch).toHaveBeenCalledOnce();
    });
});
