import { cleanup, fireEvent, render as renderUi, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { domainContracts } from "@/shared/contracts/app/domains";

const mocks = vi.hoisted(() => ({ addDomain: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));

import { AddDomainDialog } from "./add-domain-dialog";

let api: ReturnType<typeof createTestApi>;
function render(ui: ReactElement) {
    api = createTestApi();
    api.answer(domainContracts.addDomain, () => mocks.addDomain());
    return renderUi(ui, { wrapper: api.wrapper });
}
const sent = () => api.calls.filter(({ contract }) => contract === domainContracts.addDomain).map(({ body }) => body);

describe("AddDomainDialog", () => {
    beforeEach(() => {
        vi.clearAllMocks();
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

    it("adds a domain by its name alone and opens it", async () => {
        mocks.addDomain.mockReturnValue({ domainId: "domain-9", managed: false });
        render(<AddDomainDialog />);
        fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
        // The Compute is each App's, chosen when the App uses a hostname below the domain.
        expect(screen.queryByText("Compute")).toBeNull();
        fireEvent.change(screen.getByRole("textbox", { name: "Domain" }), { target: { value: "example.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
        await waitFor(() => expect(sent()).toEqual([{ name: "example.com" }]));
        await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Domain added"));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        // The list opens the new domain, with the record to add.
        expect(window.location.search).toBe("?domain=domain-9");
    });

    it("shows the API's refusal and stays open", async () => {
        mocks.addDomain.mockReturnValue(new ApiProblem(400, { detail: "Domain already added." }));
        render(<AddDomainDialog />);
        fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Domain" }), { target: { value: "example.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
        await waitFor(() => expect(mocks.error.mock.calls[0]?.[0]).toBe("Domain already added."));
        expect(sent()).toEqual([{ name: "example.com" }]);
        expect(mocks.success).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
});
