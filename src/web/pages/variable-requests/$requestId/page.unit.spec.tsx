import { act, cleanup, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import VariableRequestPage from "./page";

const status = {
    id: "r-1",
    url: "/variable-requests/r-1",
    names: ["KEY"],
    set: [],
    expiresAt: new Date(Date.now() + 60_000),
    completedAt: null,
    expired: false,
};
const request = (patch = {}) => ({
    projectName: "Shop",
    destination: "Variables of web in Shop / Production",
    requestedBy: "agent@example.test",
    note: "for checkout",
    canWrite: true,
    status,
    ...patch,
});

async function renderPage(answer: unknown) {
    const api = createTestApi();
    api.answer(appContracts.getVariableRequest, answer);
    api.answer(appContracts.getMe, new ApiProblem(401, {}));
    await act(async () => {
        render(
            <api.wrapper>
                <VariableRequestPage requestId="r-1" />
            </api.wrapper>,
        );
    });
    return api;
}

describe("VariableRequestPage", () => {
    afterEach(cleanup);

    it("shows who asks, where the values go, and the form", async () => {
        const api = await renderPage(request());
        expect(await screen.findByRole("heading", { name: "Set variables" })).toBeTruthy();
        expect(screen.getByText("Variables of web in Shop / Production").closest("p")?.textContent).toBe(
            "Saved directly to Variables of web in Shop / Production. Encrypted at rest and never shown back to the requester.",
        );
        expect(screen.getByText("agent@example.test").closest("span")?.textContent).toBe(
            "agent@example.test asks for these values.",
        );
        expect(screen.getByText(/^Expires/).textContent).toMatch(/^Expires in /);
        expect(screen.getByText("for checkout")).toBeTruthy();
        expect(screen.getByLabelText("KEY")).toBeTruthy();
        expect(api.calls.find(({ contract }) => contract === appContracts.getVariableRequest)?.params).toEqual({
            requestId: "r-1",
        });
    });

    it("keeps the form from people who cannot change the variables", async () => {
        await renderPage(request({ canWrite: false, requestedBy: null, note: null }));
        expect(await screen.findByRole("heading", { name: "You don't have access to this" })).toBeTruthy();
        expect(screen.queryByLabelText("KEY")).toBeNull();
    });

    it("says a request it cannot find, such as another Organization's, is not found", async () => {
        await renderPage(new ApiProblem(404, { detail: "Not found." }));
        expect(await screen.findByRole("heading", { name: "Request not found" })).toBeTruthy();
    });
});
