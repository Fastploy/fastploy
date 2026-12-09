import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";

const mocks = vi.hoisted(() => ({ save: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success } }));

import AlertEmailSettings from "./alert-email-settings";

let api = createTestApi();

describe("AlertEmailSettings", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.saveAlertEmailSettings, ({ body }) => {
            mocks.save(body);
            return undefined;
        });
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

    it("saves the Organization switch and the member's own", async () => {
        render(<AlertEmailSettings settings={{ organization: true, me: true }} emailAvailable />, {
            wrapper: api.wrapper,
        });
        expect(screen.getByText(/Sent when an Alert opens/)).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

        fireEvent.click(screen.getByRole("switch", { name: "Email me" }));
        fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));

        await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ organization: true, me: false }));
        await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Alert emails saved", expect.anything()));
    });

    it("says where Alerts go when the instance cannot send email", () => {
        render(<AlertEmailSettings settings={{ organization: false, me: true }} emailAvailable={false} />, {
            wrapper: api.wrapper,
        });
        expect(screen.getByText(/Email isn't set up yet/)).toBeTruthy();
        expect(screen.getByRole("switch", { name: "Email owners and admins" }).getAttribute("aria-checked")).toBe(
            "false",
        );
    });
});
