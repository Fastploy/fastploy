import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { DeviceApproval, DeviceCodeForm } from "./device-approval";

let api: ReturnType<typeof createTestApi>;
const bodiesOf = (contract: unknown) => api.calls.filter((call) => call.contract === contract).map(({ body }) => body);

describe("DeviceApproval", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
    });
    afterEach(cleanup);

    const show = () =>
        render(
            <api.wrapper>
                <DeviceApproval
                    userCode="BCDF-GHJK"
                    organizationName="Northwind"
                    projects={[
                        { id: "p-1", name: "Shop" },
                        { id: "p-2", name: "Blog" },
                    ]}
                />
            </api.wrapper>,
        );

    it("approves with the chosen Projects and says the terminal is signed in", async () => {
        api.answer(appContracts.approveDeviceLogin, undefined);
        show();
        expect(screen.getByText("BCDF-GHJK")).toBeTruthy();
        expect(screen.getByText("Northwind")).toBeTruthy();

        fireEvent.click(screen.getByLabelText("Shop"));
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));

        await waitFor(() => expect(screen.getByText(/Your terminal is signed in/)).toBeTruthy());
        expect(bodiesOf(appContracts.approveDeviceLogin)).toEqual([
            { code: "BCDF-GHJK", role: "FULL", projectIds: ["p-1"] },
        ]);
    });

    it("denies, and shows why an approval failed", async () => {
        api.answer(
            appContracts.approveDeviceLogin,
            new ApiProblem(400, { detail: "This code expired or was already used." }),
        );
        api.answer(appContracts.denyDeviceLogin, undefined);
        show();

        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(screen.getByText("This code expired or was already used.")).toBeTruthy());
        fireEvent.click(screen.getByRole("button", { name: "Deny" }));
        await waitFor(() => expect(screen.getByText(/^Denied\./)).toBeTruthy());
        expect(bodiesOf(appContracts.denyDeviceLogin)).toEqual([{ code: "BCDF-GHJK" }]);
    });

    it("falls back to a generic message when the server failed", async () => {
        api.answer(appContracts.denyDeviceLogin, new ApiProblem(500, {}));
        show();
        fireEvent.click(screen.getByRole("button", { name: "Deny" }));
        await waitFor(() => expect(screen.getByText("Something failed on our side. Try again.")).toBeTruthy());
    });
});

describe("DeviceCodeForm", () => {
    afterEach(cleanup);

    it("opens the code a person types, and explains an expired one", () => {
        const routing = createTestRouter("/device");
        render(<DeviceCodeForm invalid />, { wrapper: routing.wrapper });
        expect(screen.getByText(/That code expired or was already used/)).toBeTruthy();
        const submit = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
        expect(submit.disabled).toBe(true);

        fireEvent.change(screen.getByLabelText("Code"), { target: { value: " bcdf-ghjk " } });
        fireEvent.click(submit);
        expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/device?code=bcdf-ghjk" }));
    });
});
