import { cleanup, render, screen, waitFor } from "@testing-library/react";

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import DevicePage from "./page";

let api: ReturnType<typeof createTestApi>;
let routing: ReturnType<typeof createTestRouter>;

function page(code?: string) {
    routing = createTestRouter(code ? `/device?code=${code}` : "/device");
    render(
        <api.wrapper>
            <DevicePage />
        </api.wrapper>,
        { wrapper: routing.wrapper },
    );
}

describe("DevicePage", () => {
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
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("sends people who are signed out to sign in, and back to the same code", async () => {
        api.answer(appContracts.getDeviceLogin, new ApiProblem(401, {}));
        page("BCDF-GHJK");
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ href: "/auth?callbackURL=%2Fdevice%3Fcode%3DBCDF-GHJK" }),
            ),
        );
        cleanup();
        page();
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ href: "/auth?callbackURL=%2Fdevice" }),
            ),
        );
    });

    it("shows the approval for a pending code with the current Organization and readable Projects", async () => {
        api.answer(appContracts.getDeviceLogin, {
            pending: {
                userCode: "BCDF-GHJK",
                deviceName: "work-laptop",
                organizationName: "Northwind",
                projects: [{ id: "p-1", name: "Shop" }],
            },
        });
        page("bcdf-ghjk");
        expect(await screen.findByText("work-laptop wants access to your account.")).toBeTruthy();
        expect(screen.getByText("Northwind")).toBeTruthy();
        expect(screen.getByLabelText("Shop")).toBeTruthy();
        expect(api.calls[0]?.query).toEqual({ code: "bcdf-ghjk" });
    });

    it("asks for the code when it is missing or no longer pending", async () => {
        api.answer(appContracts.getDeviceLogin, { pending: null });
        page("OLD1-CODE");
        expect(await screen.findByText(/That code expired or was already used/)).toBeTruthy();
        cleanup();
        page();
        expect(await screen.findByText("Enter the code your terminal shows.")).toBeTruthy();
        expect(screen.queryByText(/That code expired/)).toBeNull();
        expect(routing.navigate).not.toHaveBeenCalled();
    });
});
