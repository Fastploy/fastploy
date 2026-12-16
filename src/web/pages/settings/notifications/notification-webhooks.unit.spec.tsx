import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { NotificationWebhookViewModel } from "@/shared/model/notification-webhook.model";
import { Dialog, DialogContent } from "@/web/components/ui/dialog";
import { DialogContext } from "@/web/lib/states/dialog-context";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    save: vi.fn(),
    remove: vi.fn(),
    test: vi.fn(),
    reveal: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
    useDialog: (selector: (state: { openDialog: typeof mocks.openDialog }) => unknown) =>
        selector({ openDialog: mocks.openDialog }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));

import NotificationWebhooks from "./notification-webhooks";
import { environmentSummary } from "./notification-webhooks.utils";

const hookId = "5f0c2a8e-8a4b-4d61-9a39-0c4f8e2b7d10";
const environments = [
    { id: "env-prod", name: "Shop · Production" },
    { id: "env-staging", name: "Shop · Staging" },
];
const production: NotificationWebhookViewModel = {
    id: hookId,
    name: "Production",
    hint: "hooks.slack.com ···abcd",
    events: ["deployment.failed", "alerts"],
    environmentIds: ["env-prod"],
};

function openMenu(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: `${name} options` }), { key: "ArrowDown" });
}

describe("environmentSummary", () => {
    it("names every Environment, the chosen ones, or none left", () => {
        expect(environmentSummary([], environments)).toBe("All Environments");
        expect(environmentSummary(["env-staging", "env-prod"], environments)).toBe("Shop · Production, Shop · Staging");
        expect(environmentSummary(["env-deleted"], environments)).toBe("No Environment");
    });
});

let api = createTestApi();
/** Each route answers what its mock returns, given the body or the Webhook's ID. */
const answering =
    (mock: (value: unknown) => unknown, of: "body" | "webhookId") =>
    (received: { body: unknown; params: Record<string, string> }) =>
        mock(of === "body" ? received.body : received.params.webhookId);

describe("NotificationWebhooks", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.saveNotificationWebhook, answering(mocks.save, "body"));
        api.answer(appContracts.deleteNotificationWebhook, answering(mocks.remove, "webhookId"));
        api.answer(appContracts.sendTestNotification, answering(mocks.test, "webhookId"));
        api.answer(appContracts.revealWebhookSigningSecret, answering(mocks.reveal, "webhookId"));
        vi.spyOn(api.queryClient, "invalidateQueries");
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

    it("says how to start without Webhooks", () => {
        render(<NotificationWebhooks webhooks={[]} environments={environments} />, { wrapper: api.wrapper });
        expect(screen.getByText("No Webhooks yet")).toBeTruthy();
        expect(document.querySelector("[data-webhook]")).toBeNull();
    });

    it("lists each Webhook with its hint, events and Environments", () => {
        render(
            <NotificationWebhooks
                webhooks={[production, { ...production, id: "hook-2", name: "Everything", environmentIds: [] }]}
                environments={environments}
            />,
            { wrapper: api.wrapper },
        );
        const rows = [...document.querySelectorAll<HTMLElement>("[data-webhook]")];
        expect(rows).toHaveLength(2);
        expect(within(rows[0]).getByText("hooks.slack.com ···abcd")).toBeTruthy();
        expect(rows[0].textContent).toContain("Deployments failed, Alerts · Shop · Production");
        expect(rows[1].textContent).toContain("All Environments");
    });

    it("adds a Webhook with every event by default, the chosen events and Environments", async () => {
        render(<NotificationWebhooks webhooks={[]} environments={environments} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Add Webhook" }));
        const dialog = screen.getByRole("dialog", { name: "Add Webhook" });
        fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Staging" } });
        fireEvent.change(within(dialog).getByLabelText("Webhook URL"), {
            target: { value: "https://hooks.slack.com/services/x" },
        });
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "Alerts" }));
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "Shop · Staging" }));
        fireEvent.click(within(dialog).getByRole("button", { name: "Add Webhook" }));

        await waitFor(() =>
            expect(mocks.save).toHaveBeenCalledWith({
                name: "Staging",
                url: "https://hooks.slack.com/services/x",
                events: ["deployment.succeeded", "deployment.failed", "deployment.rolled_back"],
                environmentIds: ["env-staging"],
            }),
        );
        await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Webhook saved"));
        expect(api.queryClient.invalidateQueries).toHaveBeenCalled();
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("refuses a Webhook without events before saving", async () => {
        render(<NotificationWebhooks webhooks={[]} environments={environments} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Add Webhook" }));
        const dialog = screen.getByRole("dialog", { name: "Add Webhook" });
        for (const event of ["Deployments succeeded", "Deployments failed", "Rollbacks", "Alerts"])
            fireEvent.click(within(dialog).getByRole("checkbox", { name: event }));
        fireEvent.click(within(dialog).getByRole("button", { name: "Add Webhook" }));
        expect(await within(dialog).findByText("Choose at least one event.")).toBeTruthy();
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("edits a Webhook from its menu, keeping the saved URL when the field stays empty", async () => {
        render(<NotificationWebhooks webhooks={[production]} environments={environments} />, { wrapper: api.wrapper });
        openMenu("Production");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
        const dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        expect(within(dialog).getByPlaceholderText("Saved: hooks.slack.com ···abcd")).toBeTruthy();
        expect(within(dialog).getByText("Leave empty to keep the saved URL.")).toBeTruthy();
        fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
        await waitFor(() =>
            expect(mocks.save).toHaveBeenCalledWith({
                id: hookId,
                name: "Production",
                url: "",
                events: ["deployment.failed", "alerts"],
                environmentIds: ["env-prod"],
            }),
        );
    });

    it("opens a second edit with the values the first one saved", async () => {
        const { rerender } = render(<NotificationWebhooks webhooks={[production]} environments={environments} />, {
            wrapper: api.wrapper,
        });
        openMenu("Production");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
        let dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Production alerts" } });
        fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        // Reading the list again after the save brings the saved Webhook.
        rerender(
            <NotificationWebhooks
                webhooks={[{ ...production, name: "Production alerts" }]}
                environments={environments}
            />,
        );

        openMenu("Production alerts");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
        dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe("Production alerts");
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "Alerts" }));
        fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
        await waitFor(() =>
            expect(mocks.save).toHaveBeenLastCalledWith({
                id: hookId,
                name: "Production alerts",
                url: "",
                events: ["deployment.failed"],
                environmentIds: ["env-prod"],
            }),
        );
    });

    it("shows a failed save in the dialog", async () => {
        mocks.save.mockReturnValue(new ApiProblem(400, { detail: "Choose Environments of this Organization." }));
        render(<NotificationWebhooks webhooks={[production]} environments={environments} />, { wrapper: api.wrapper });
        openMenu("Production");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
        const dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
        await waitFor(() =>
            expect(mocks.toastError).toHaveBeenCalledWith(
                "Choose Environments of this Organization.",
                expect.anything(),
            ),
        );
        expect(api.queryClient.invalidateQueries).not.toHaveBeenCalled();
    });

    it("sends a test message and deletes a Webhook only after confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<NotificationWebhooks webhooks={[production]} environments={environments} />, { wrapper: api.wrapper });
        openMenu("Production");
        fireEvent.click(screen.getByRole("menuitem", { name: "Send test message" }));
        await waitFor(() => expect(mocks.test).toHaveBeenCalledWith(hookId));
        for (let attempt = 0; attempt < 2; attempt++) {
            openMenu("Production");
            fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
            await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(attempt + 1));
        }
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(hookId));
        await waitFor(() => expect(api.queryClient.invalidateQueries).toHaveBeenCalled());
    });

    it("shows a Webhook's signing secret on request, in a dialog that copies it", async () => {
        mocks.reveal.mockReturnValueOnce(new ApiProblem(404, { detail: "Webhook not found." }));
        mocks.reveal.mockReturnValueOnce({ secret: "whsec_abc" });
        render(<NotificationWebhooks webhooks={[production]} environments={environments} />, { wrapper: api.wrapper });
        for (let attempt = 0; attempt < 2; attempt++) {
            openMenu("Production");
            fireEvent.click(screen.getByRole("menuitem", { name: "Show signing secret" }));
            await waitFor(() => expect(mocks.reveal).toHaveBeenCalledTimes(attempt + 1));
        }
        await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
        await waitFor(() => expect(mocks.openDialog).toHaveBeenCalledTimes(1));
        expect(mocks.reveal).toHaveBeenCalledWith(hookId);
        cleanup();
        const [dialog] = mocks.openDialog.mock.calls[0] as [ReactElement];
        render(
            <Dialog open>
                <DialogContent>
                    <DialogContext.Provider value={{ closeDialog: mocks.closeDialog }}>{dialog}</DialogContext.Provider>
                </DialogContent>
            </Dialog>,
            { wrapper: createTestRouter().wrapper },
        );
        expect(screen.getByText("whsec_abc")).toBeTruthy();
        // The last Close is the footer button; the first is the header's.
        fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
        expect(mocks.closeDialog).toHaveBeenCalledWith(true);
    });
});
