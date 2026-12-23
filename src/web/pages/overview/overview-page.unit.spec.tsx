import { act, cleanup, render, screen } from "@testing-library/react";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./overview-dashboard", () => ({
    default: ({ data }: { data: { projects: unknown[] } }) => <p>{data.projects.length} Projects</p>,
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import OverviewPage from "./overview-page";

let api: ReturnType<typeof createTestApi>;

function renderPage() {
    const routing = createTestRouter("/");
    render(
        <routing.wrapper>
            <api.wrapper>
                <OverviewPage />
            </api.wrapper>
        </routing.wrapper>,
    );
}

beforeEach(() => {
    api = createTestApi();
});
afterEach(cleanup);

it("shows the Overview the API answers", async () => {
    api.answer(appContracts.getOverview, {
        data: {
            isAdmin: true,
            projects: [{ id: "p", name: "Shop", apps: [] }],
            deployments: [],
            computes: [],
        },
    });
    renderPage();
    expect(screen.getByRole("status", { name: "Loading page" })).toBeTruthy();
    expect(await screen.findByText("1 Projects")).toBeTruthy();
});

it("says what failed when the Overview cannot load", async () => {
    api.answer(appContracts.getOverview, new ApiProblem(500, { requestId: "req-1" }));
    renderPage();
    expect(await screen.findByText("Something failed on our side. Try again.")).toBeTruthy();
});

it("reads the usage again on its own, as Monitoring does", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
        vi.useRealTimers();
    });
    api.answer(appContracts.getOverview, {
        data: { isAdmin: true, projects: [], deployments: [], computes: [] },
    });
    renderPage();
    await screen.findByText("0 Projects");
    const reads = () => api.calls.filter(({ contract }) => contract === appContracts.getOverview).length;
    expect(reads()).toBe(1);
    await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(reads()).toBe(2);
});

it("keeps the Overview on screen while Alerts that could not be read are read again", async () => {
    api.answer(appContracts.getOverview, {
        data: { isAdmin: true, projects: [], deployments: [], computes: [] },
    });
    api.answer(appContracts.listAlerts, new ApiProblem(500, {}));
    renderPage();
    expect(await screen.findByText("0 Projects")).toBeTruthy();
    api.answer(appContracts.listAlerts, () => new Promise(() => undefined));
    act(() => void api.queryClient.invalidateQueries());
    expect(screen.getByText("0 Projects")).toBeTruthy();
});
