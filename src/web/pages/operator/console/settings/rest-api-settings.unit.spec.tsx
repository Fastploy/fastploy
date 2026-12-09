import { cleanup, fireEvent, render as renderDom, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock("../../use-audit-reason", () => ({ useAuditReason: () => mocks.verify }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import RestApiSettings from "./rest-api-settings";

let api: ReturnType<typeof createTestApi>;
const Routing = createTestRouter().wrapper;
const render = (ui: ReactElement) =>
    renderDom(ui, {
        wrapper: ({ children }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
const saved = () =>
    api.calls.filter(({ contract }) => contract === appContracts.setOpenApiSpecEnabled).map(({ body }) => body);

beforeEach(() => {
    api = createTestApi();
});

afterEach(() => {
    cleanup();
    vi.resetAllMocks();
});
it("does not change the setting when the reason or verification is cancelled", async () => {
    mocks.verify.mockResolvedValue(undefined);
    render(<RestApiSettings openApiEnabled={false} />);
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
    expect(saved()).toEqual([]);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
});
it("restores the displayed value when the verified change is refused", async () => {
    mocks.verify.mockResolvedValue("Docs for a partner");
    api.answer(appContracts.setOpenApiSpecEnabled, new ApiProblem(403, { detail: "Permission revoked" }));
    render(<RestApiSettings openApiEnabled={false} />);
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(saved()).toEqual([{ enabled: true, reason: "Docs for a partner" }]));
    expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ title: "Publish the OpenAPI description?" }), {
        action: "setOpenApiSpecEnabled",
        target: "platform",
    });
    await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"));
});
