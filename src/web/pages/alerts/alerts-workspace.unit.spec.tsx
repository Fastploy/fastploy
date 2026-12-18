import { act, cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { type AlertRow, alertsContracts } from "@/shared/contracts/app/alerts";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useAlerts } from "@/web/lib/hooks/use-alerts";
import { AlertsWorkspace } from "./alerts-workspace";

/**
 * The Alerts page's queue and Alert at `url`, inside a test API whose `GET /alerts` answers `listed` and whose
 * `POST /alerts/read` keeps the marks, as the server does, or answers `refusal`.
 */
function render(
    listed: AlertRow[],
    {
        refusal,
        url = "/alerts",
        admin,
        emails = { organization: true, emailAvailable: true },
    }: {
        refusal?: ApiProblem;
        url?: string;
        admin?: boolean;
        emails?: { organization: boolean; emailAvailable: boolean };
    } = {},
) {
    const api = createTestApi();
    const routing = createTestRouter(url);
    let rows = listed;
    if (admin !== undefined) api.answer(appContracts.getMe, testMe({ admin }));
    api.answer(appContracts.getNotifications, {
        emailAvailable: emails.emailAvailable,
        alertEmails: { organization: emails.organization, me: true },
        usageAlerts: [],
        webhooks: [],
        environments: [],
    } as never);
    api.answer(alertsContracts.listAlerts, () => rows);
    api.answer(
        alertsContracts.setAlertsRead,
        refusal ??
            (({ body }: { body: unknown }) => {
                const { alertIds, read } = body as { alertIds: string[]; read: boolean };
                rows = rows.map((row) => (alertIds.includes(row.id) ? { ...row, read } : row));
                return undefined;
            }),
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
    renderUi(<Listed />, { wrapper });
    /** The server's Alerts change, as a live update tells the page, and the page reads them again. */
    const relist = async (next: AlertRow[]) => {
        rows = next;
        await act(() => api.queryClient.invalidateQueries({ queryKey: ["app", "alerts"] }));
    };
    return { api, routing, relist };
}

/** The workspace as the Alerts page shows it: from the Alerts every surface reads. */
function Listed() {
    const { data } = useAlerts();
    return data ? <AlertsWorkspace alerts={data} /> : null;
}

const readCalls = (api: ReturnType<typeof createTestApi>) =>
    api.calls.filter(({ contract }) => contract === alertsContracts.setAlertsRead).map(({ body }) => body);

const alert = (id: string, overrides: Partial<AlertRow> = {}): AlertRow => ({
    id,
    kind: "SERVER_OFFLINE",
    subjectName: `Server node-${id} on Compute Production`,
    path: `/compute/compute-1?server=node-${id}`,
    detail: "Fastploy has not heard from this Server since 25 Sep 2026, 11:50 UTC.",
    appId: null,
    openedAt: new Date("2026-09-25T11:55:00Z"),
    resolvedAt: null,
    read: false,
    ...overrides,
});

const queue = (name: string) => within(screen.getByRole("list", { name }));
const detail = () => within(screen.getByRole("region", { name: "Alert" }));

describe("AlertsWorkspace", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("queues open Alerts by kind and subject, where it lives beneath, and shows the first beside the queue", async () => {
        render([alert("1"), alert("2", { resolvedAt: new Date("2026-09-25T12:10:00Z") })]);
        const item = await screen.findByRole("button", { name: /Server offline · node-1/ });
        expect(item.getAttribute("aria-current")).toBe("true");
        expect(within(item).getByText("Compute Production")).toBeTruthy();
        expect(within(item).getByRole("img", { name: "Unread" })).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Open 1" })).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Resolved 1" })).toBeTruthy();
        expect(detail().getByRole("heading", { name: "Server offline · node-1" })).toBeTruthy();
        expect(detail().getByRole("link", { name: "Open Server node-1" }).getAttribute("href")).toBe(
            "/compute/compute-1?server=node-1",
        );
        expect(detail().getByText("Not resolved yet")).toBeTruthy();
        expect(screen.getByText("1 unread")).toBeTruthy();
    });

    it("opens the Alert the address names, on its own tab", async () => {
        const resolvedAt = new Date("2026-09-25T12:10:00Z");
        const { routing } = render(
            [alert("1"), alert("2", { kind: "BACKUP_FAILED", subjectName: "Nightly", path: "/backups", resolvedAt })],
            { url: "/alerts?alert=2" },
        );
        expect(await screen.findByRole("tab", { name: "Resolved 1", selected: true })).toBeTruthy();
        expect(detail().getByRole("heading", { name: "Backup failed · Nightly" })).toBeTruthy();
        expect(detail().getByRole("list").textContent).toContain("Resolved");
        expect(detail().queryByText(/on its own/)).toBeNull();
        expect(detail().queryByRole("button", { name: /Mark as/ })).toBeNull();
        // Back to the queue, as a phone shows it: the address forgets the Alert.
        fireEvent.click(detail().getByRole("button", { name: "Alerts" }));
        await waitFor(() => expect(routing.path()).toBe("/alerts"));
    });

    it("chooses a row with a click or the arrow keys, keeping the choice in the address", async () => {
        const { routing } = render([alert("1"), alert("2")]);
        fireEvent.click(await screen.findByRole("button", { name: /node-2/ }));
        await waitFor(() => expect(routing.path()).toBe("/alerts?alert=2"));
        fireEvent.keyDown(screen.getByRole("button", { name: /node-2/ }), { key: "ArrowUp" });
        await waitFor(() => expect(routing.path()).toBe("/alerts?alert=1"));
    });

    it("keeps raw system text out of the first line, behind Technical details", async () => {
        render([
            alert("1", {
                kind: "REPLICA_CRASH_LOOP",
                subjectName: "api (Shop · Production)",
                appId: "api",
                detail: "A Replica can't start. Deploy again to recreate its variables and files.\nCreateContainerConfigError: secret not found",
            }),
        ]);
        expect(
            await screen.findByText("A Replica can't start. Deploy again to recreate its variables and files."),
        ).toBeTruthy();
        expect(screen.getByText("CreateContainerConfigError: secret not found").closest("details")).toBeTruthy();
    });

    it("shows an App's open Alerts as one row, worst first, and a Volume's apart", async () => {
        const app = { subjectName: "api (Shop · Production)", appId: "api" };
        render([
            alert("1", {
                ...app,
                kind: "DEPLOYMENT_FAILED",
                path: "/shop/env-1/api/deployments",
                detail: "The rollout failed.",
            }),
            alert("2", {
                ...app,
                kind: "REPLICA_CRASH_LOOP",
                path: "/shop/env-1/api",
                detail: "A Replica keeps restarting.",
            }),
            alert("3", {
                kind: "VOLUME_FULL",
                subjectName: "/var/lib/fp-postgres of api (Shop · Production)",
                appId: "api",
            }),
        ]);
        await screen.findByRole("list", { name: "Open Alerts" });
        expect(queue("Open Alerts").getAllByRole("button")).toHaveLength(2);
        expect(detail().getByRole("heading", { name: "Replicas keep crashing · api" })).toBeTruthy();
        expect(detail().getByText("Also: Deployment failed")).toBeTruthy();
        expect(detail().getByText("Shop · Production", { exact: false })).toBeTruthy();
    });

    it("shows 25 rows, then more on request", async () => {
        render(Array.from({ length: 30 }, (_, index) => alert(`o${index}`)));
        await screen.findByText("Showing 25 of 30");
        expect(queue("Open Alerts").getAllByRole("button")).toHaveLength(25);
        fireEvent.click(screen.getByRole("button", { name: "Load more" }));
        expect(queue("Open Alerts").getAllByRole("button")).toHaveLength(30);
        expect(screen.queryByText(/^Showing/)).toBeNull();
        expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("says nothing needs attention when no Alert is open, with the way to the resolved ones", async () => {
        const { routing } = render([alert("1", { resolvedAt: new Date() })]);
        expect(await screen.findByText("Nothing needs attention")).toBeTruthy();
        expect(screen.getByText("No open Alerts.")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Resolved Alerts" }));
        await waitFor(() => expect(routing.path()).toBe("/alerts?tab=resolved"));
    });

    it("keeps unread Alerts first, marks one or all read, and has the sidebar's count read again", async () => {
        const { api } = render([
            alert("1", { read: true }),
            alert("2"),
            alert("3"),
            alert("4", { resolvedAt: new Date() }),
        ]);
        await screen.findByRole("list", { name: "Open Alerts" });
        const invalidate = vi.spyOn(api.queryClient, "invalidateQueries");
        expect(
            queue("Open Alerts")
                .getAllByRole("button")
                .map(({ textContent }) => textContent?.slice(0, 23)),
        ).toEqual(["Server offline · node-2", "Server offline · node-3", "Server offline · node-1"]);
        expect(screen.getByText("2 unread · 1 read")).toBeTruthy();

        await act(async () => fireEvent.click(detail().getByRole("button", { name: "Mark as read" })));
        expect(readCalls(api)).toEqual([{ alertIds: ["2"], read: true }]);
        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["app", "alerts"] }));
        // The marked row stays where it is until the page loads again, and offers the way back.
        expect(detail().getByRole("button", { name: "Mark as unread" })).toBeTruthy();
        expect(detail().getByText("Read")).toBeTruthy();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark all as read" })));
        expect(readCalls(api).at(-1)).toEqual({ alertIds: ["3"], read: true });
        await waitFor(() => expect(screen.getByText("All 3 read")).toBeTruthy());
        expect(screen.queryByRole("button", { name: "Mark all as read" })).toBeNull();
    });

    it("marks every Alert of a grouped row, and marks it unread again", async () => {
        const app = { subjectName: "api (Shop · Production)", appId: "api" };
        const { api } = render([
            alert("1", { ...app, kind: "DEPLOYMENT_FAILED" }),
            alert("2", { ...app, kind: "REPLICA_CRASH_LOOP" }),
        ]);
        await screen.findByRole("region", { name: "Alert" });
        await act(async () => fireEvent.click(detail().getByRole("button", { name: "Mark as read" })));
        expect(readCalls(api)).toEqual([{ alertIds: ["2", "1"], read: true }]);
        await act(async () => fireEvent.click(await detail().findByRole("button", { name: "Mark as unread" })));
        expect(readCalls(api).at(-1)).toEqual({ alertIds: ["2", "1"], read: false });
        expect(await detail().findByRole("button", { name: "Mark as read" })).toBeTruthy();
    });

    it("marks all read 200 at a time", async () => {
        const { api } = render(Array.from({ length: 250 }, (_, index) => alert(`o${index}`)));
        await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Mark all as read" })));
        await waitFor(() => expect(readCalls(api)).toHaveLength(2));
        expect(readCalls(api).map((body) => (body as { alertIds: string[] }).alertIds.length)).toEqual([200, 50]);
    });

    describe("keeps the Alert being read in place", () => {
        const heading = () => detail().getByRole("heading", { level: 2 }).textContent;

        it("when a new Alert arrives above it", async () => {
            const { relist } = render([alert("1")]);
            await screen.findByRole("heading", { name: "Server offline · node-1" });
            await relist([alert("0", { openedAt: new Date("2026-09-25T12:30:00Z") }), alert("1")]);
            await screen.findByRole("button", { name: /node-0/ });
            expect(heading()).toBe("Server offline · node-1");
        });

        it("when it resolves while open", async () => {
            const { relist } = render([alert("1"), alert("2")]);
            await screen.findByRole("heading", { name: "Server offline · node-1" });
            await relist([alert("1", { resolvedAt: new Date() }), alert("2")]);
            await waitFor(() => expect(screen.getByRole("tab", { name: "Resolved 1" })).toBeTruthy());
            expect(heading()).toBe("Server offline · node-1");
            expect(screen.getByRole("tab", { name: "Open 1", selected: true })).toBeTruthy();
            expect(detail().queryByRole("button", { name: /Mark as/ })).toBeNull();
        });

        it("when every Alert is marked read", async () => {
            const { relist } = render([alert("1"), alert("2")]);
            await screen.findByRole("heading", { name: "Server offline · node-1" });
            await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark all as read" })));
            await relist([alert("2", { read: true }), alert("1", { read: true })]);
            await screen.findByText("All 2 read");
            expect(heading()).toBe("Server offline · node-1");
        });
    });

    describe("says who hears of an Alert", () => {
        const foot = () => detail().getByText(/Alert|Email/, { selector: ".a-foot > span" }).textContent;

        it("in general for a member, and only on opening for a sign-in", async () => {
            render([alert("1", { kind: "SERVER_SIGN_IN" })], { admin: false });
            await screen.findByRole("heading", { name: /Someone signed in/ });
            expect(foot()).toBe("Owners and admins can be emailed when an Alert opens.");
            expect(detail().queryByRole("link", { name: /Notification settings/ })).toBeNull();
        });

        it.each([
            [
                { organization: true, emailAvailable: true },
                "Fastploy emails owners and admins who have Alert emails on, and posts to Webhooks, when an Alert opens and when it resolves.",
            ],
            [{ organization: false, emailAvailable: true }, "Alert emails are off for this Organization."],
            [
                { organization: true, emailAvailable: false },
                "Email isn't set up yet. Alerts show here and on Webhooks.",
            ],
        ])("as the Organization's settings say for an admin (%j)", async (emails, line) => {
            render([alert("1")], { admin: true, emails });
            await waitFor(() => expect(foot()).toBe(line));
            expect(detail().getByRole("link", { name: /Notification settings/ })).toBeTruthy();
        });
    });

    it("colours what failed red and usage past its level amber", async () => {
        render([alert("1"), alert("2", { kind: "SERVER_CPU_HIGH", read: true })]);
        await screen.findByRole("heading", { name: "Server offline · node-1" });
        expect(detail().getByText("Open").className).toContain("chip-danger");
        fireEvent.click(screen.getByRole("button", { name: /node-2/ }));
        await waitFor(() => expect(detail().getByText("Open").className).toContain("chip-warn"));
    });

    it("on a phone, opens an Alert as a step Back undoes, its heading focused, and returns to its row", async () => {
        const phone = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
        vi.stubGlobal("matchMedia", () => phone);
        try {
            const { routing } = render([alert("1"), alert("2")]);
            fireEvent.click(await screen.findByRole("button", { name: /node-2/ }));
            await waitFor(() => expect(routing.path()).toBe("/alerts?alert=2"));
            const title = await screen.findByRole("heading", { level: 1, name: "Server offline · node-2" });
            await waitFor(() => expect(document.activeElement).toBe(title));
            fireEvent.click(detail().getByRole("button", { name: "Alerts" }));
            // A step back in the history, as the browser's Back takes; the spec's router reads it once asked to.
            expect(routing.router.history.location.href).toBe("/alerts");
            await act(() => routing.router.load());
            await waitFor(() => expect(document.activeElement?.getAttribute("data-alert-id")).toBe("2"));
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("puts an Alert back when the server refuses to mark it", async () => {
        const { api } = render([alert("1")], { refusal: new ApiProblem(403, { title: "Not allowed." }) });
        await screen.findByRole("button", { name: "Mark as read" });
        const invalidate = vi.spyOn(api.queryClient, "invalidateQueries");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark as read" })));
        expect(await screen.findByRole("button", { name: "Mark as read" })).toBeTruthy();
        expect(invalidate).not.toHaveBeenCalled();
    });
});
