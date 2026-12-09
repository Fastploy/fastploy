import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { DeploymentRow } from "@/shared/contracts/app/deployments";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { summaryLine } from "./deployment-history.utils";
import DeploymentsList from "./deployments-list";

const NOW = new Date("2026-11-24T15:00:00Z");
const reason = "The image ghcr.io/acme/web:1 does not exist. Check its name and tag.";

const row = (id: string, overrides: Partial<DeploymentRow> = {}): DeploymentRow => ({
    id,
    appId: `app-${id}`,
    appName: `App ${id}`,
    gitBranch: "main",
    projectId: "project-1",
    projectName: "Shop",
    environmentId: "env-1",
    environmentName: "production",
    status: "APPLIED",
    trigger: "deploy",
    triggeredBy: "alex",
    forceBuild: false,
    gitCommitHash: null,
    gitCommitMessage: null,
    image: null,
    imageDigest: null,
    errorMessage: null,
    failedStage: null,
    imageCopy: null,
    createdAt: new Date("2026-11-24T14:00:00Z"),
    ...overrides,
});

function renderList(rows: DeploymentRow[]) {
    const api = createTestApi();
    api.answer(appContracts.listDeployments, { items: rows, nextCursor: null });
    api.answer(appContracts.listProjects, { projects: [], computes: [] });
    const routing = createTestRouter("/deployments");
    render(<DeploymentsList />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
    return api;
}

beforeEach(() => {
    vi.useFakeTimers({
        shouldAdvanceTime: true,
        now: NOW,
        toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

it("groups by day and says what shipped, who started it, and where a failure stopped", async () => {
    renderList([
        row("1", {
            status: "DEPLOYING",
            gitCommitHash: "a41f9c2aaaaaaa",
            gitCommitMessage: "Show delivery dates on the cart\n\nLonger body",
            trigger: "push",
            triggeredBy: null,
            createdAt: new Date("2026-11-24T14:58:00Z"),
        }),
        row("2", {
            status: "ERROR",
            failedStage: "IMAGE",
            errorMessage: reason,
            createdAt: new Date("2026-11-24T12:00:00Z"),
        }),
        row("3", {
            status: "SUPERSEDED",
            forceBuild: true,
            gitCommitHash: "1234567abc",
            gitCommitMessage: "Bump web",
            createdAt: new Date("2026-11-23T10:00:00Z"),
        }),
        row("4", {
            image: "ghcr.io/acme/web:1.29",
            imageDigest: "sha256:3f2a3f2a3f2a3f2a",
            createdAt: new Date("2026-11-20T10:00:00Z"),
        }),
    ]);

    const today = await screen.findByRole("region", { name: "Today" });
    expect(within(today).getByText("Show delivery dates on the cart")).toBeTruthy();
    expect(within(today).getByText("a41f9c2")).toBeTruthy();
    expect(within(today).getByText("Push to main")).toBeTruthy();
    expect(within(today).getByRole("list", { name: "Progress" }).textContent).toMatch(/QueuedBuildDeploy2:00Live/);
    expect(within(today).getByText("Stopped at Pull.")).toBeTruthy();
    expect(within(today).getByText(reason)).toBeTruthy();
    expect(
        within(today)
            .getAllByRole("link", { name: "Logs" })
            .map((link) => link.getAttribute("href")),
    ).toEqual(["/project-1/env-1/app-1/deployments?logs=1", "/project-1/env-1/app-2/deployments?logs=2"]);
    expect(within(today).getByRole("link", { name: "App 1" }).getAttribute("href")).toBe(
        "/project-1/env-1/app-1/deployments",
    );

    const yesterday = screen.getByRole("region", { name: "Yesterday" });
    expect(within(yesterday).getByText("Replaced")).toBeTruthy();
    expect(within(yesterday).getByText("Deploy by alex · Rebuild")).toBeTruthy();
    expect(within(yesterday).getByRole("button", { name: "Copy commit SHA" })).toBeTruthy();

    expect(screen.getAllByRole("region")).toHaveLength(3);
    expect(screen.getByText("ghcr.io/acme/web:1.29")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy image" })).toBeTruthy();
});

it("shows a database's Deployment waiting for image storage, then copying its image, where others are queued", async () => {
    const at = new Date("2026-11-24T14:58:00Z");
    renderList([
        row("1", { status: "PENDING", imageCopy: "WAITING_FOR_STORAGE", createdAt: at }),
        row("2", { status: "PENDING", imageCopy: "COPYING", createdAt: at }),
    ]);
    await screen.findAllByRole("list", { name: "Progress" });
    expect(screen.getAllByRole("list", { name: "Progress" }).map(({ textContent }) => textContent)).toEqual([
        "Waiting for image storage2:00BuildDeployLive",
        "Copying image2:00BuildDeployLive",
    ]);
});

it("asks the API for what the filters choose, and says when nothing matches", async () => {
    const api = renderList([]);
    expect(await screen.findByText("No deployments yet")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Failed" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search Deployments" }), { target: { value: "cart" } });
    await vi.advanceTimersByTimeAsync(300);

    expect(await screen.findByText("No Deployments match these filters")).toBeTruthy();
    const queries = api.calls
        .filter(({ contract }) => contract === appContracts.listDeployments)
        .map(({ query }) => query);
    expect(queries.at(-1)).toMatchObject({ state: "failed", search: "cart", limit: "50" });
});

it("says what is under way and what failed in the last day", () => {
    expect(summaryLine({ active: 1, failedLastDay: 1, failedLastDayStillRunning: 1 })).toBe(
        "1 deploying now · 1 failed in the last 24 hours, its previous version still running",
    );
    expect(summaryLine({ active: 0, failedLastDay: 3, failedLastDayStillRunning: 1 })).toBe(
        "3 failed in the last 24 hours, 1 with their previous version still running",
    );
    expect(summaryLine({ active: 0, failedLastDay: 0, failedLastDayStillRunning: 0 })).toBe(
        "No failures in the last 24 hours",
    );
});
