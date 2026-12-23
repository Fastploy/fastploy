import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { plainFailure, presentFailure, presentProblem } from "@/web/lib/api/problem-ui";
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
        expect(block.className).toContain("bg-warn-soft");
        expect(screen.getByText("Technical details")).toBeTruthy();
        expect(block.textContent).toContain("Status 503 · compute_offline · Request ID req-1");
    });

    it("shows an unexpected failure in red with its request ID", () => {
        shown(500, { detail: "Something failed on our side. Try again.", requestId: "req-2" });
        const block = screen.getByRole("alert");
        expect(block.textContent).toContain("Something failed on our side. Try again.");
        expect(block.className).toContain("bg-danger-soft");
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

    it("reads again on Try again, once at a time, but offers no retry of what would answer the same", async () => {
        const read = Promise.withResolvers<void>();
        const onRetry = vi.fn(() => read.promise);
        const block = (status: number) => (
            <ErrorBlock presentation={presentFailure(new ApiProblem(status, {}))} onRetry={onRetry} />
        );
        const { rerender } = render(block(500), { wrapper: createTestRouter("/p-1/e-1").wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        const waiting = await screen.findByRole("button", { name: "Trying again…" });
        expect(waiting.getAttribute("aria-disabled")).toBe("true");
        fireEvent.click(waiting);
        await act(async () => read.resolve());
        expect(screen.getByRole("button", { name: "Try again" }).getAttribute("aria-disabled")).toBe("false");
        expect(onRetry).toHaveBeenCalledOnce();
        for (const status of [401, 403, 404]) {
            rerender(block(status));
            expect(screen.queryByRole("button")).toBeNull();
        }
    });

    it("keeps the focus while it reads again, then hands it to the page's title once what loaded shows", async () => {
        const read = Promise.withResolvers<void>();
        const page = (failed: boolean) => (
            <main>
                <h1>Domains</h1>
                {failed && (
                    <ErrorBlock presentation={presentFailure(new ApiProblem(500, {}))} onRetry={() => read.promise} />
                )}
            </main>
        );
        const { rerender } = render(page(true), { wrapper: createTestRouter("/domains").wrapper });
        const button = screen.getByRole("button", { name: "Try again" });
        button.focus();
        fireEvent.click(button);
        expect(document.activeElement).toBe(await screen.findByRole("button", { name: "Trying again…" }));
        await act(async () => read.resolve());
        rerender(page(false));
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Domains" })));
    });

    it("shows a failure the page words itself, without technical details it does not have", () => {
        render(<ErrorBlock presentation={plainFailure("This page didn't load.", { fix: "Check your connection." })} />);
        const block = screen.getByRole("alert");
        expect(block.textContent).toBe("This page didn't load.Check your connection.");
    });
});
