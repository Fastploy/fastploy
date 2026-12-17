import { render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import { VariableRequestForm } from "./variable-request-form";

let api: ReturnType<typeof createTestApi>;
const render = (ui: React.ReactElement) => baseRender(ui, { wrapper: api.wrapper });

const status = (patch: Partial<VariableRequestStatusModel> = {}): VariableRequestStatusModel => ({
    id: "r-1",
    url: "/variable-requests/r-1",
    names: ["STRIPE_SECRET_KEY", "RESEND_API_KEY"],
    set: ["STRIPE_SECRET_KEY"],
    expiresAt: new Date(Date.now() + 60_000),
    completedAt: null,
    expired: false,
    ...patch,
});

describe("VariableRequestForm", () => {
    beforeEach(() => {
        api = createTestApi();
    });
    afterEach(cleanup);

    it("masks each value, marks names that are set, and completes when every name has one", async () => {
        api.answer(appContracts.fulfillVariableRequest, status({ completedAt: new Date() }));
        render(
            <VariableRequestForm
                destination="Variables of web in Shop / Production"
                requestId="r-1"
                status={status()}
            />,
        );

        const stripe = screen.getByLabelText("STRIPE_SECRET_KEY") as HTMLInputElement;
        expect(stripe.type).toBe("password");
        expect(stripe.placeholder).toBe("Leave blank to keep the saved value");
        const save = screen.getByRole("button", { name: "Save variables" }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);

        fireEvent.change(screen.getByLabelText("RESEND_API_KEY"), { target: { value: "re_1" } });
        fireEvent.click(save);

        await waitFor(() => expect(screen.getByRole("heading", { name: "All values saved" })).toBeTruthy());
        expect(api.calls[0]).toMatchObject({
            params: { requestId: "r-1" },
            body: { values: { RESEND_API_KEY: "re_1" } },
        });
    });

    it("says which names are saved and reveals a value on request", () => {
        render(
            <VariableRequestForm
                destination="Variables of web in Shop / Production"
                requestId="r-1"
                status={status()}
            />,
        );
        expect(screen.getByText("Saved. Type to replace.")).toBeTruthy();
        expect(screen.getByText("Not set yet")).toBeTruthy();

        const resend = screen.getByLabelText("RESEND_API_KEY") as HTMLInputElement;
        fireEvent.click(screen.getByRole("button", { name: "Show RESEND_API_KEY" }));
        expect(resend.type).toBe("text");
        fireEvent.click(screen.getByRole("button", { name: "Hide RESEND_API_KEY" }));
        expect(resend.type).toBe("password");
    });

    it("shows why saving failed and keeps the form", async () => {
        const answers = [
            new ApiProblem(400, { detail: "This request expired. Ask for a new link." }),
            new ApiProblem(500, {}),
        ];
        api.answer(appContracts.fulfillVariableRequest, () => answers.shift());
        render(
            <VariableRequestForm
                destination="Variables of web in Shop / Production"
                requestId="r-1"
                status={status()}
            />,
        );
        fireEvent.change(screen.getByLabelText("RESEND_API_KEY"), { target: { value: "x" } });

        fireEvent.click(screen.getByRole("button", { name: "Save variables" }));
        await waitFor(() => expect(screen.getByText("This request expired. Ask for a new link.")).toBeTruthy());
        fireEvent.click(screen.getByRole("button", { name: "Save variables" }));
        await waitFor(() => expect(screen.getByText("Something failed on our side. Try again.")).toBeTruthy());
    });

    it("says when the request is already complete or expired", () => {
        render(
            <VariableRequestForm
                destination="Variables of web in Shop / Production"
                requestId="r-1"
                status={status({ completedAt: new Date() })}
            />,
        );
        expect(screen.getByRole("heading", { name: "All values saved" })).toBeTruthy();
        expect(screen.getByText("Variables of web in Shop / Production")).toBeTruthy();
        cleanup();
        render(
            <VariableRequestForm
                destination="Variables of web in Shop / Production"
                requestId="r-1"
                status={status({ expired: true })}
            />,
        );
        expect(screen.getByRole("heading", { name: "Request expired" })).toBeTruthy();
        expect(screen.getByText("fastploy env request")).toBeTruthy();
    });
});
