import { act, cleanup, fireEvent, render as renderUi, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { type AlertRow, alertsContracts } from "@/shared/contracts/app/alerts";
import { useAlerts } from "@/web/lib/hooks/use-alerts";
import AlertsList from "./alerts-list";

/** The test API's providers inside a router at `url`, for components that link or navigate. */
function withRouting(api: ReturnType<typeof createTestApi>, routing = createTestRouter("/alerts")) {
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

/**
 * Renders inside a test API whose `GET /alerts` answers `listed` and whose `POST /alerts/read` keeps the marks, as the
 * server does, or answers `refusal`.
 */
function render(ui: ReactElement, refusal?: ApiProblem, listed: AlertRow[] = []) {
    const api = createTestApi();
    let rows = listed;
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
    renderUi(ui, { wrapper: withRouting(api) });
    return api;
}

/** The list as the Alerts page shows it: from the Alerts every surface reads. */
function Listed() {
    const { data } = useAlerts();
    return data ? <AlertsList alerts={data} /> : null;
}

const readCalls = (api: ReturnType<typeof createTestApi>) =>
    api.calls.filter(({ contract }) => contract === alertsContracts.setAlertsRead).map(({ body }) => body);

const alert = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    kind: "SERVER_OFFLINE" as const,
    subjectName: `Server node-${id} on Compute Production`,
    path: `/compute/compute-1`,
    detail: "Fastploy has not heard from this Server since 25 Sep 2026, 11:50 UTC.",
    appId: null,
    openedAt: new Date("2026-09-25T11:55:00Z"),
    resolvedAt: null,
    read: false,
    ...overrides,
});

describe("AlertsList", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("lists open Alerts first, each linking to its subject, and resolved ones below", () => {
        render(
            <AlertsList
                alerts={[
                    alert("1"),
                    alert("2", {
                        kind: "BACKUP_FAILED",
                        subjectName: "Nightly",
                        path: "/backups",
                        detail: "The latest Backup failed.",
                        resolvedAt: new Date("2026-09-25T12:10:00Z"),
                    }),
                ]}
            />,
        );
        expect(screen.getAllByRole("heading").map(({ textContent }) => textContent)).toEqual(["Open", "Resolved"]);
        // The row's title names the problem and its subject; the whole row opens the page to fix it on.
        const link = screen.getByRole("link", { name: "Server offline · Server node-1 on Compute Production" });
        expect(link.getAttribute("href")).toBe("/compute/compute-1");
        const openTime = screen.getAllByRole("time")[0];
        expect(openTime.getAttribute("title")).toBe("Opened 25 Sep 2026, 11:55 UTC");
        const resolvedLink = screen.getByRole("link", { name: "Backup failed · Nightly" });
        expect(resolvedLink.getAttribute("href")).toBe("/backups");
        const resolvedTime = screen.getAllByRole("time")[1];
        expect(resolvedTime.textContent).toMatch(/^Resolved /);
        expect(resolvedTime.getAttribute("title")).toBe(
            "Opened 25 Sep 2026, 11:55 UTC · Resolved 25 Sep 2026, 12:10 UTC",
        );
    });

    it("keeps raw system text out of the first line, behind Technical details", () => {
        render(
            <AlertsList
                alerts={[
                    alert("1", {
                        kind: "REPLICA_CRASH_LOOP",
                        detail: "A Replica can't start. Deploy again to recreate its variables and files.\nCreateContainerConfigError: secret not found",
                    }),
                ]}
            />,
        );
        expect(
            screen.getByText("A Replica can't start. Deploy again to recreate its variables and files."),
        ).toBeTruthy();
        expect(screen.getByText("Technical details")).toBeTruthy();
        expect(screen.getByText("CreateContainerConfigError: secret not found").closest("details")).toBeTruthy();
    });

    it("shows an App's open Alerts as one row, worst first", () => {
        const app = { subjectName: "api (Shop · Production)", appId: "api" };
        render(
            <AlertsList
                alerts={[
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
                        detail: "A Replica stopped with exit code 1 and keeps restarting.",
                    }),
                ]}
            />,
        );
        expect(screen.getAllByRole("link")).toHaveLength(1);
        const link = screen.getByRole("link", { name: "Replicas keep crashing · api (Shop · Production)" });
        expect(link.getAttribute("href")).toBe("/shop/env-1/api");
        expect(screen.getByText("A Replica stopped with exit code 1 and keeps restarting.")).toBeTruthy();
        expect(screen.getByText("Also: Deployment failed")).toBeTruthy();
        expect(screen.queryByText("The rollout failed.")).toBeNull();
    });

    it("keeps a Volume's Alert in its own row, apart from its App's", () => {
        render(
            <AlertsList
                alerts={[
                    alert("1", { kind: "REPLICA_CRASH_LOOP", subjectName: "db (Shop · Production)", appId: "db" }),
                    alert("2", { kind: "VOLUME_FULL", subjectName: "/var/lib/fp-postgres of db", appId: "db" }),
                ]}
            />,
        );
        expect(screen.getByRole("link", { name: "Volume almost full · /var/lib/fp-postgres of db" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "Replicas keep crashing · db (Shop · Production)" })).toBeTruthy();
        expect(screen.queryByText(/^Also:/)).toBeNull();
    });

    it("shows a one-line detail with no Technical details", () => {
        render(<AlertsList alerts={[alert("1")]} />);
        expect(screen.queryByText("Technical details")).toBeNull();
    });

    it("pages each group past ten Alerts", () => {
        const resolvedAt = new Date("2026-09-25T12:10:00Z");
        render(
            <AlertsList
                alerts={[
                    ...Array.from({ length: 11 }, (_, index) => alert(`open-${index}`)),
                    ...Array.from({ length: 3 }, (_, index) => alert(`resolved-${index}`, { resolvedAt })),
                ]}
            />,
        );
        expect(screen.getAllByRole("link", { name: /node-open-/ })).toHaveLength(10);
        expect(screen.getAllByRole("link", { name: /node-resolved-/ })).toHaveLength(3);
        expect(screen.getAllByRole("navigation", { name: "Pages" })).toHaveLength(1);
    });

    it("says nothing needs attention when no Alert is open, and hides an empty resolved list", () => {
        render(<AlertsList alerts={[]} />);
        expect(screen.getByText("Nothing needs attention")).toBeTruthy();
        expect(screen.queryByText(/Notification settings/)).toBeNull();
        expect(screen.queryByRole("heading", { name: "Resolved" })).toBeNull();
    });

    it("lists unread open Alerts first, marks one or all read, and has the sidebar's count read again", async () => {
        const api = render(<Listed />, undefined, [
            alert("1", { read: true }),
            alert("2"),
            alert("3"),
            alert("4", { resolvedAt: new Date() }),
        ]);
        await screen.findByRole("heading", { name: "Open" });
        // The list, which the sidebar counts and the Overview shows, goes stale after the change.
        const invalidate = vi.spyOn(api.queryClient, "invalidateQueries");
        const titles = screen.getAllByRole("link").map(({ textContent }) => textContent);
        expect(titles.slice(0, 3)).toEqual([
            "Server offline · Server node-2 on Compute Production",
            "Server offline · Server node-3 on Compute Production",
            "Server offline · Server node-1 on Compute Production",
        ]);
        // Only open Alerts can be marked; the read one offers the way back.
        expect(screen.getAllByRole("button", { name: "Mark as read" })).toHaveLength(2);
        expect(screen.getAllByRole("button", { name: "Mark as unread" })).toHaveLength(1);

        await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Mark as read" })[0]));
        expect(readCalls(api)).toEqual([{ alertIds: ["2"], read: true }]);
        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["app", "alerts"] }));
        // The marked row stays where it is until the page loads again.
        expect(screen.getAllByRole("button", { name: "Mark as unread" })).toHaveLength(2);

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark all as read" })));
        expect(readCalls(api).at(-1)).toEqual({ alertIds: ["3"], read: true });
        await waitFor(() => expect(screen.queryByRole("button", { name: "Mark all as read" })).toBeNull());
    });

    it("puts an Alert back when the server refuses to mark it", async () => {
        const api = render(<Listed />, new ApiProblem(403, { title: "Not allowed." }), [alert("1")]);
        await screen.findByRole("button", { name: "Mark as read" });
        const invalidate = vi.spyOn(api.queryClient, "invalidateQueries");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark as read" })));
        expect(await screen.findByRole("button", { name: "Mark as read" })).toBeTruthy();
        expect(invalidate).not.toHaveBeenCalled();
    });
});
