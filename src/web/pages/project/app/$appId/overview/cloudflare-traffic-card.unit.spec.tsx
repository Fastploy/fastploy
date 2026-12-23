import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    card: vi.fn((props: { title: string; headline?: string; detail?: string; points?: unknown[] }) => (
        <section aria-label={props.title}>
            {props.headline} · {props.detail} · {props.points?.length ?? "loading"}
        </section>
    )),
    assign: vi.fn(),
}));
vi.mock("@/web/components/custom/metric-chart-card", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/web/components/custom/metric-chart-card")>()),
    MetricChartCard: mocks.card,
}));

import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { CloudflareTraffic } from "@/shared/model/metrics.model";
import { CloudflareTrafficCard } from "./cloudflare-traffic-card";

let api = createTestApi();
const HOUR = 3_600_000;

function show(answer: CloudflareTraffic | ApiProblem, range: "1h" | "7d" = "1h") {
    api.answer(appContracts.getAppCloudflareTraffic, () => answer);
    return render(<CloudflareTrafficCard appId="app-1" range={range} />, { wrapper: api.wrapper });
}

describe("CloudflareTrafficCard", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        vi.stubGlobal(
            "location",
            Object.assign(new URL("http://localhost/projects/p1/apps/app-1?tab=monitoring"), { assign: mocks.assign }),
        );
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("shows nothing for an App without proxied hostnames", async () => {
        const query = vi.fn(() => ({ state: "none" as const }));
        api.answer(appContracts.getAppCloudflareTraffic, query);
        const { container } = render(<CloudflareTrafficCard appId="app-1" range="1h" />, { wrapper: api.wrapper });
        await waitFor(() => expect(query).toHaveBeenCalled());
        expect(container.textContent).toBe("");
        expect(mocks.card).not.toHaveBeenCalled();
    });

    it("draws cached and uncached requests, the cached share and what Cloudflare blocked", async () => {
        const now = Date.now();
        show({
            state: "ready",
            hostnames: ["shop.test", "www.shop.test"],
            from: now - HOUR,
            requests: 200,
            cachedRequests: 150,
            mitigatedRequests: 7,
            points: [{ at: now - 60_000, requests: 200, cachedRequests: 150 }],
        });
        const card = await screen.findByRole("region", { name: "Cloudflare traffic" });
        await waitFor(() =>
            expect(card.textContent).toBe(
                "200 requests · 75% from Cloudflare's cache · 7 blocked or challenged. shop.test, www.shop.test · 1",
            ),
        );
        expect(mocks.card).toHaveBeenLastCalledWith(
            expect.objectContaining({
                kind: "stacked-bar",
                points: [{ at: now - 60_000, cachedRequests: 150, uncachedRequests: 50 }],
            }),
            undefined,
        );
    });

    it("says how much of a long range the zone's plan covers, and when blocked requests are unknown", async () => {
        const now = Date.now();
        show(
            {
                state: "ready",
                hostnames: ["shop.test"],
                from: now - 24 * HOUR,
                requests: 0,
                cachedRequests: 0,
                mitigatedRequests: null,
                points: [],
            },
            "7d",
        );
        const card = await screen.findByRole("region", { name: "Cloudflare traffic" });
        await waitFor(() =>
            expect(card.textContent).toContain(
                "Nothing cached · last 24 hours, as far back as the zone's plan reads. shop.test",
            ),
        );
        expect(card.textContent).not.toContain("blocked");
    });

    it("asks to reconnect Cloudflare for analytics, and shows Cloudflare's refusal or a failed request", async () => {
        api.answer(appContracts.startCloudflareConnect, { url: "https://dash.cloudflare.test/consent" });
        const reconnect = show({
            state: "reconnect",
            message: "Reconnect Cloudflare to allow showing traffic analytics.",
        });
        expect(await screen.findByText("Reconnect Cloudflare to allow showing traffic analytics.")).toBeTruthy();
        fireEvent.click(await screen.findByRole("button", { name: "Reconnect Cloudflare" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
        // Cloudflare's consent comes back to the App's Monitoring, where reconnecting started.
        expect(api.calls.find(({ contract }) => contract === appContracts.startCloudflareConnect)?.body).toEqual({
            returnTo: "/projects/p1/apps/app-1?tab=monitoring",
        });
        reconnect.unmount();

        const refused = show({ state: "error", message: "Cloudflare's analytics could not be read. HTTP 403" });
        expect(await screen.findByText("Cloudflare's analytics could not be read. HTTP 403")).toBeTruthy();

        // The answer it had stays when a later read fails; without one, it says so and asks again on request.
        await act(async () => {
            api.answer(appContracts.getAppCloudflareTraffic, new ApiProblem(500, { title: "Internal error" }));
            await api.queryClient.invalidateQueries();
        });
        expect(screen.getByText("Cloudflare's analytics could not be read. HTTP 403")).toBeTruthy();
        refused.unmount();

        api.queryClient.clear();
        show(new ApiProblem(500, { title: "Internal error" }));
        expect(await screen.findByText("Fastploy couldn't ask Cloudflare just now.")).toBeTruthy();
        api.answer(appContracts.getAppCloudflareTraffic, { state: "error", message: "Cloudflare refused." });
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("Cloudflare refused.")).toBeTruthy();
    });

    it("asks a member who cannot reconnect Cloudflare to ask an admin", async () => {
        api.answer(appContracts.getMe, testMe({ admin: false }));
        show({ state: "reconnect", message: "Reconnect Cloudflare to allow showing traffic analytics." });
        expect(await screen.findByText("Ask an admin to reconnect Cloudflare.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Reconnect Cloudflare" })).toBeNull();
    });
});
