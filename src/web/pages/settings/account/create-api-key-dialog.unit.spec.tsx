import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ close: vi.fn() }));
vi.mock("@/web/lib/states/dialog-context", () => ({ useDialogContext: () => ({ closeDialog: mocks.close }) }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));

import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { RestApiKeyMetadata } from "@/shared/model/rest-api-key.model";
import { Dialog, DialogContent } from "@/web/components/ui/dialog";
import { CreateApiKeyDialog } from "./create-api-key-dialog";
import { keySummary } from "./rest-api-keys.utils";

function inDialog(children: ReactNode, api = createTestApi()) {
    render(
        <api.wrapper>
            <Dialog open>
                <DialogContent>{children}</DialogContent>
            </Dialog>
        </api.wrapper>,
    );
    return api;
}

describe("CreateApiKeyDialog", () => {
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
    afterEach(cleanup);

    it("creates a key limited to the Projects someone checks, and hands over the raw key once", async () => {
        const onCreated = vi.fn();
        const api = inDialog(
            <CreateApiKeyDialog
                projects={[
                    { id: "p-1", name: "Shop" },
                    { id: "p-2", name: "Blog" },
                ]}
                onCreated={onCreated}
            />,
        );

        api.answer(appContracts.createApiKey, { rawApiKey: "raw-key" });
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Factory" } });
        fireEvent.click(screen.getByLabelText("Blog"));
        fireEvent.click(screen.getByRole("button", { name: "Create key" }));

        await waitFor(() => expect(onCreated).toHaveBeenCalledWith("raw-key"));
        expect(api.calls[0]?.body).toEqual({ name: "Factory", expiresAt: null, role: "FULL", projectIds: ["p-2"] });
        expect(mocks.close).toHaveBeenCalledWith(true);
    });

    it("offers no Project list when there is nothing to limit to", () => {
        inDialog(<CreateApiKeyDialog projects={[]} onCreated={vi.fn()} />);
        expect(screen.queryByText("Projects")).toBeNull();
        expect(screen.getByText("Access")).toBeTruthy();
    });
});

describe("keySummary", () => {
    const key = (patch: Partial<RestApiKeyMetadata>) =>
        ({
            id: "k",
            name: "k",
            createdAt: new Date(0),
            expiresAt: null,
            role: "FULL",
            projectIds: [],
            environmentIds: [],
            source: "SETTINGS",
            lastUsedAt: null,
            lastUserAgent: null,
            ...patch,
        }) as RestApiKeyMetadata;

    it("says what the key may do and where", () => {
        expect(keySummary(key({}))).toBe("Full access, all Projects");
        expect(keySummary(key({ role: "DEPLOY", projectIds: ["a", "b"] }))).toBe("Deploy only, 2 Projects");
        expect(keySummary(key({ role: "READ", projectIds: ["a"] }))).toBe("Read only, 1 Project");
        expect(keySummary(key({ environmentIds: ["e"], projectIds: ["a"] }))).toContain("1 Environment");
        expect(keySummary(key({ environmentIds: ["e", "f"] }))).toContain("2 Environments");
        expect(keySummary(key({ source: "CLI" }))).toBe("CLI login · Full access, all Projects");
    });
});
