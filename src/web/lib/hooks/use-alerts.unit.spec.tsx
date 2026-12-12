import { act, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { type AlertRow, alertsContracts } from "@/shared/contracts/app/alerts";
import { openAlerts, useAlertReads, useAlerts } from "./use-alerts";

const mocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));

const row = (id: string, overrides: Partial<AlertRow> = {}): AlertRow => ({
    id,
    kind: "SERVER_OFFLINE",
    subjectName: id,
    detail: "Fastploy has not heard from this Server.",
    path: "/compute/c1",
    appId: null,
    openedAt: new Date("2026-09-16T12:00:00Z"),
    resolvedAt: null,
    read: false,
    ...overrides,
});

/** The list and its marks inside a test API that keeps marks as the server does, or refuses them. */
function renderAlerts(listed: AlertRow[], refusal?: ApiProblem) {
    const api = createTestApi();
    let rows = listed;
    api.answer(alertsContracts.listAlerts, () => rows);
    api.answer(
        alertsContracts.setAlertsRead,
        refusal ??
            (({ body }: { body: unknown }) => {
                const { alertIds, read } = body as { alertIds: string[]; read: boolean };
                rows = rows.map((alert) => (alertIds.includes(alert.id) ? { ...alert, read } : alert));
                return undefined;
            }),
    );
    const hook = renderHook(() => ({ alerts: useAlerts(), reads: useAlertReads() }), { wrapper: api.wrapper });
    return { api, ...hook };
}

const readOf = (alerts: AlertRow[] | undefined) => Object.fromEntries((alerts ?? []).map(({ id, read }) => [id, read]));

beforeEach(() => vi.clearAllMocks());

describe("openAlerts", () => {
    it("splits the open Alerts into those not read and those read, and leaves resolved ones out", () => {
        const resolvedAt = new Date();
        const split = openAlerts([row("a"), row("b", { read: true }), row("c", { resolvedAt })]);
        expect(split.unread.map(({ id }) => id)).toEqual(["a"]);
        expect(split.read.map(({ id }) => id)).toEqual(["b"]);
    });
});

describe("useAlertReads", () => {
    it("marks at once, saves, and announces with an Undo that marks them unread again", async () => {
        const { api, result } = renderAlerts([row("a"), row("b")]);
        await waitFor(() => expect(result.current.alerts.isSuccess).toBe(true));

        act(() => result.current.reads.mark(["a", "b"], true, true));
        await waitFor(() => expect(readOf(result.current.alerts.data)).toEqual({ a: true, b: true }));
        await waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
        const [message, { action }] = mocks.success.mock.calls[0] as [string, { action: { onClick: () => void } }];
        expect(message).toBe("2 Alerts marked as read");

        act(() => action.onClick());
        await waitFor(() => expect(readOf(result.current.alerts.data)).toEqual({ a: false, b: false }));
        const saved = api.calls.filter(({ contract }) => contract === alertsContracts.setAlertsRead);
        await waitFor(() =>
            expect(saved.map(({ body }) => body)).toEqual([
                { alertIds: ["a", "b"], read: true },
                { alertIds: ["a", "b"], read: false },
            ]),
        );
    });

    it("puts back only the Alerts it changed when the server refuses", async () => {
        const refusal = new ApiProblem(409, { detail: "Alerts are read-only right now.", code: "conflict" });
        const { result } = renderAlerts([row("a"), row("b", { read: true })], refusal);
        await waitFor(() => expect(result.current.alerts.isSuccess).toBe(true));

        // Mark all as read sends the already-read one too; a refusal must not mark it unread.
        act(() => result.current.reads.mark(["a", "b"], true));
        await waitFor(() => expect(mocks.error).toHaveBeenCalledWith("Alerts are read-only right now."));
        expect(readOf(result.current.alerts.data)).toEqual({ a: false, b: true });
    });
});
