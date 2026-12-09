import { cleanup, render, screen } from "@testing-library/react";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./overview-dashboard", () => ({
    default: ({ data, computeOptions }: { data: { projects: unknown[] }; computeOptions: unknown[] }) => (
        <p>
            {data.projects.length} Projects, {computeOptions.length} Computes
        </p>
    ),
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

it("shows the Overview the API answers, with the Computes a new Project may use", async () => {
    api.answer(appContracts.getOverview, {
        data: {
            isAdmin: true,
            projects: [{ id: "p", name: "Shop", apps: [] }],
            deployments: [],
            alerts: [],
            readOpenAlerts: 0,
            computes: [],
        },
        computeOptions: [{ id: "c", name: "Primary" }],
    });
    renderPage();
    expect(screen.getByRole("status", { name: "Loading page" })).toBeTruthy();
    expect(await screen.findByText("1 Projects, 1 Computes")).toBeTruthy();
});

it("says what failed when the Overview cannot load", async () => {
    api.answer(appContracts.getOverview, new ApiProblem(500, { requestId: "req-1" }));
    renderPage();
    expect(await screen.findByText("Something failed on our side. Try again.")).toBeTruthy();
});
