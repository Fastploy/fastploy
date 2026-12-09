import { render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { presentProblem } from "@/web/lib/api/problem-ui";
import { ErrorBlock } from "./error-block";

const shown = (status: number, members: Record<string, unknown> = {}, thing?: string) =>
    render(
        <ErrorBlock presentation={presentProblem(new ApiProblem(status, { title: "Title", ...members }), { thing })} />,
        { wrapper: createTestRouter("/p-1/e-1").wrapper },
    );

describe("ErrorBlock", () => {
    it("says what failed, then the fix, with the status, code and request ID under Technical details", () => {
        shown(503, {
            detail: "Fastploy can't reach this Compute right now. Check that its Servers are online, then try again.",
            code: "compute_offline",
            fix: "Check that its Servers are online, then try again.",
            requestId: "req-1",
        });
        const block = screen.getByRole("alert");
        expect(block.textContent).toContain("Fastploy can't reach this Compute right now.");
        expect(screen.getByText("Check that its Servers are online, then try again.")).toBeTruthy();
        expect(block.className).toContain("border-warning");
        expect(screen.getByText("Technical details")).toBeTruthy();
        expect(block.textContent).toContain("Status 503 · compute_offline · Request ID req-1");
    });

    it("shows an unexpected failure in red with its request ID", () => {
        shown(500, { detail: "Something failed on our side. Try again.", requestId: "req-2" });
        const block = screen.getByRole("alert");
        expect(block.textContent).toContain("Something failed on our side. Try again.");
        expect(block.className).toContain("border-destructive");
        expect(block.textContent).toContain("Status 500 · Request ID req-2");
    });

    it("names what was not found, and offers to sign in again from where the person is", () => {
        shown(404, {}, "Deployment");
        expect(screen.getByRole("alert").textContent).toContain("Deployment not found.");

        shown(401);
        expect(screen.getByRole("link", { name: "Sign in again" }).getAttribute("href")).toBe(
            "/auth?callbackURL=%2Fp-1%2Fe-1",
        );
    });
});
