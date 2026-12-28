import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { DeploymentRow } from "@/shared/contracts/app/deployments";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { failureLine } from "./deployment-history.utils";
import { cliLogsCommand } from "./deployment-row-actions";
import { deploymentsQuery, type Filters, NO_FILTERS } from "./deployments-filters";
import DeploymentsList from "./deployments-list";

const onClear = vi.fn();
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { canWriteApp: () => true } }),
}));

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
    buildSeconds: null,
    createdAt: new Date("2026-11-24T14:00:00Z"),
    ...overrides,
});

function renderList(rows: DeploymentRow[], filters: Filters = NO_FILTERS) {
    const api = createTestApi();
    api.answer(appContracts.listDeployments, { items: rows, nextCursor: null });
    api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
    const routing = createTestRouter("/deployments");
    render(<DeploymentsList filters={filters} onClear={onClear} />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
    return { api, routing };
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

it("groups by day and says what shipped, who started it and how, and where a failure stopped", async () => {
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
    // What started it shows in its column, the line that stands in for it on narrow pages, and the avatar's place.
    expect(within(today).getAllByText("Push to main").length).toBeGreaterThan(0);
    expect(within(today).getByRole("list", { name: "Progress" }).textContent).toBe("QueuedBuildDeployLive");
    expect(within(today).getByText(`Stopped at Pull. ${reason}`)).toBeTruthy();
    expect(
        within(today)
            .getAllByRole("link", { name: "Logs" })
            .map((link) => link.getAttribute("href")),
    ).toEqual(["/deployments/1", "/deployments/2"]);
    // The row opens the Deployment's page.
    expect(within(today).getByRole("link", { name: "App 1" }).getAttribute("href")).toBe("/deployments/1");
    // Under way it can be cancelled; failed, there is nothing to roll back to.
    expect(within(today).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(within(today).queryByRole("button", { name: "Roll back" })).toBeNull();

    const yesterday = screen.getByRole("region", { name: "Yesterday" });
    expect(within(yesterday).getByText("Replaced")).toBeTruthy();
    expect(within(yesterday).getAllByText("Deploy · Rebuild").length).toBeGreaterThan(0);
    // The avatar names who and what started it, which the narrow page folds into it.
    expect(within(yesterday).getByText("alex · Deploy · Rebuild")).toBeTruthy();
    expect(within(yesterday).getByRole("button", { name: "Roll back" })).toBeTruthy();
    expect(within(yesterday).getByRole("button", { name: "More for App 3" })).toBeTruthy();

    expect(screen.getAllByRole("region")).toHaveLength(3);
    // An image by its own name, the whole reference on hover.
    expect(screen.getByText("web:1.29").title).toBe("ghcr.io/acme/web:1.29");
    // The live one deploys again.
    expect(
        within(screen.getByText("web:1.29").closest("li") as HTMLElement).getByRole("button", {
            name: "Redeploy",
        }),
    ).toBeTruthy();
});

it("holds back Redeploy on a live row while its App deploys again, and says why", async () => {
    renderList([
        row("2", { appId: "app-1", status: "BUILDING", createdAt: new Date("2026-11-24T14:59:00Z") }),
        row("1", { appId: "app-1", gitCommitMessage: "Live one" }),
        row("3", { appId: "app-3", gitCommitMessage: "Other live one" }),
    ]);
    const held = within((await screen.findByText("Live one")).closest("li") as HTMLElement).getByRole("button", {
        name: "Redeploy",
    });
    expect(held.getAttribute("aria-disabled")).toBe("true");
    fireEvent.focus(held);
    expect(
        (await screen.findAllByText("This App is deploying now. Redeploy once it finishes.")).length,
    ).toBeGreaterThan(0);
    // Another App's live row still deploys again.
    const other = within(screen.getByText("Other live one").closest("li") as HTMLElement).getByRole("button", {
        name: "Redeploy",
    });
    expect(other.getAttribute("aria-disabled")).toBeNull();
});

it.each([
    [
        "an image",
        { image: "ghcr.io/acme/web:1.29" },
        "Roll back to ghcr.io/acme/web:1.29?",
        /this image with the settings and variables it ran with/,
    ],
    [
        "a commit",
        { gitCommitHash: "1234567abc", gitCommitMessage: "Bump web" },
        "Roll back to 1234567?",
        /commit 1234567 \(Bump web\)/,
    ],
    [
        "a Deployment without either",
        {},
        /^Roll back to the Deployment of /,
        /with the settings and variables it ran with/,
    ],
])("rolls a row back to %s once confirmed, then opens the new Deployment", async (_what, source, title, says) => {
    const { api, routing } = renderList([row("3", { status: "SUPERSEDED", ...source })]);
    api.answer(appContracts.rollBackApp, { deploymentId: "new-1", message: "Rolling back" });
    const rollBacks = () => api.calls.filter(({ contract }) => contract === appContracts.rollBackApp);
    fireEvent.click(await screen.findByRole("button", { name: "Roll back" }));
    await waitFor(() => expect(useConfirmDialog.getState().isDialogOpen).toBe(true));
    const { data, closeDialog } = useConfirmDialog.getState();
    expect(data?.title).toMatch(title);
    expect(data?.description).toMatch(says);
    expect(rollBacks()).toHaveLength(0);
    act(() => closeDialog(true));
    await waitFor(() => expect(routing.navigate).toHaveBeenCalledWith({ href: "/deployments/new-1" }));
    expect(rollBacks().map(({ params }) => params)).toEqual([{ appId: "app-3", deploymentId: "3" }]);
});

it("shows a database's Deployment waiting for image storage, then copying its image, where others are queued", async () => {
    const at = new Date("2026-11-24T14:58:00Z");
    renderList([
        row("1", { status: "PENDING", imageCopy: "WAITING_FOR_STORAGE", createdAt: at }),
        row("2", { status: "PENDING", imageCopy: "COPYING", createdAt: at }),
    ]);
    await screen.findAllByRole("list", { name: "Progress" });
    expect(screen.getAllByRole("list", { name: "Progress" }).map(({ textContent }) => textContent)).toEqual([
        "Waiting for image storageBuildDeployLive",
        "Copying imageBuildDeployLive",
    ]);
    expect(screen.getAllByText("2:00").map((clock) => clock.className)).toEqual(["dur live", "dur live"]);
});

it("says how long a finished Build took, and nothing for a Deployment that built nothing", async () => {
    renderList([
        row("1", { gitCommitMessage: "Built one", buildSeconds: 71 }),
        row("2", { gitCommitMessage: "Image one", image: "nginx:1.29" }),
    ]);
    const built = (await screen.findByText("Built one")).closest("li") as HTMLElement;
    expect(within(built).getByTitle("Built in 1m 11s").textContent).toBe("1m 11s");
    const image = screen.getByText("nginx:1.29").closest("li") as HTMLElement;
    expect(image.querySelector(".dur")?.textContent).toBe("");
});

it("asks the API for what the filters choose, and offers to clear them when nothing matches", async () => {
    const { api } = renderList([], { ...NO_FILTERS, state: "failed", search: "cart" });
    await vi.advanceTimersByTimeAsync(300);
    expect(await screen.findByText("No Deployments match")).toBeTruthy();
    const queries = api.calls
        .filter(({ contract }) => contract === appContracts.listDeployments)
        .map(({ query }) => query);
    expect(queries.at(-1)).toMatchObject({ state: "failed", search: "cart", limit: "25" });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(onClear).toHaveBeenCalledOnce();
});

it("says when there is no Deployment yet", async () => {
    renderList([]);
    expect(await screen.findByText("No deployments yet")).toBeTruthy();
});

it("adds a query key only for a filter that narrows, so the unfiltered list is the one the page's loader read", () => {
    expect(deploymentsQuery(NO_FILTERS, "")).toEqual({});
    expect(deploymentsQuery({ ...NO_FILTERS, state: "active" }, "")).toEqual({ state: "active" });
    expect(deploymentsQuery({ ...NO_FILTERS, state: "SUPERSEDED", projectId: "p" }, "web")).toEqual({
        status: "SUPERSEDED",
        projectId: "p",
        search: "web",
    });
});

it("says what failed in the last day", () => {
    expect(failureLine({ active: 1, failedLastDay: 1, failedLastDayStillRunning: 1 })).toBe(
        "1 failed in the last 24 hours, its App still has a Live Deployment",
    );
    expect(failureLine({ active: 0, failedLastDay: 2, failedLastDayStillRunning: 2 })).toBe(
        "2 failed in the last 24 hours, their Apps still have a Live Deployment",
    );
    expect(failureLine({ active: 0, failedLastDay: 3, failedLastDayStillRunning: 1 })).toBe(
        "3 failed in the last 24 hours, 1 of them on an App that still has a Live Deployment",
    );
    expect(failureLine({ active: 0, failedLastDay: 0, failedLastDayStillRunning: 0 })).toBe(
        "No failures in the last 24 hours",
    );
});

it("writes the CLI command for a Deployment's log, quoting names a shell would split", () => {
    expect(cliLogsCommand({ id: "d1", appName: "web", projectName: "Shop", environmentName: "production" })).toBe(
        "fastploy logs web --deployment-id d1 --project Shop --environment production",
    );
    expect(cliLogsCommand({ id: "d1", appName: "web", projectName: "Bob's shop", environmentName: "pr 12" })).toBe(
        "fastploy logs web --deployment-id d1 --project 'Bob'\\''s shop' --environment 'pr 12'",
    );
});

it("keeps the Deployments listed when a later read fails", async () => {
    const { api } = renderList([row("d1")]);
    expect(await screen.findByText("App d1")).toBeTruthy();
    api.answer(appContracts.listDeployments, new ApiProblem(500, {}));
    await act(async () => api.queryClient.invalidateQueries());
    expect(screen.getByText("App d1")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
});

it("says why the Deployments could not be read at first, and reads them again on Try again", async () => {
    const { api } = renderList([]);
    api.answer(appContracts.listDeployments, new ApiProblem(500, {}));
    const retry = await screen.findByRole("button", { name: "Try again" });
    api.answer(appContracts.listDeployments, { items: [row("d1")], nextCursor: null });
    fireEvent.click(retry);
    expect(await screen.findByText("App d1")).toBeTruthy();
});
