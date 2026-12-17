import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import NoOrganization from "./no-organization";

afterEach(cleanup);

function renderPage(api: ReturnType<typeof createTestApi>) {
    const { wrapper: Routing } = createTestRouter("/");
    render(<NoOrganization email="me@example.com" />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
}

it("says when the invitations can't be read, with Try again and a way out", async () => {
    const api = createTestApi();
    let fail = true;
    api.answer(appContracts.listOwnInvitations, () =>
        fail ? new ApiProblem(503, { title: "Service Unavailable", detail: "Fastploy is restarting." }) : [],
    );
    renderPage(api);
    expect(await screen.findByRole("heading", { name: "Can't check your invitations" })).toBeTruthy();
    expect(document.querySelector(".pb-lede")?.textContent).toMatch(/^Signed in as me@example.com\. .+/);
    expect(screen.getByRole("button", { name: "Switch account" })).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "No Organization yet" })).toBeTruthy());
});
