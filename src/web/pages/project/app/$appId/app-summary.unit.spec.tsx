import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApp } from "@/__tests__/app-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import AppSummary from "./app-summary";

const mocks = vi.hoisted(() => ({
    refresh: vi.fn(),
    appStatus: new Map<string, { deploymentStatus: string }>(),
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: mocks.refresh }) }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useAppStatus: (selector: (state: { appStatus: typeof mocks.appStatus }) => unknown) =>
        selector({ appStatus: mocks.appStatus }),
}));
vi.mock("./managed-by-file", () => ({ FileChip: () => null }));

const app = createTestApp({ domains: [] });
const onOpenTab = vi.fn();
const summary = (tab = "overview") => (
    <AppSummary app={app} vaultLink={null} undeployed={["Variables"]} tab={tab} onOpenTab={onOpenTab} />
);
const live = (deploymentStatus: string) => mocks.appStatus.set(app.id, { deploymentStatus });

afterEach(() => {
    cleanup();
    mocks.appStatus.clear();
    vi.clearAllMocks();
});

it("hides saved changes while the deploy that applies them runs, and reads them again once it ends", () => {
    live("BUILDING");
    const view = render(summary());
    expect(screen.queryByText(/Saved, not deployed/)).toBeNull();

    live("DEPLOYING");
    view.rerender(summary());
    expect(mocks.refresh).not.toHaveBeenCalled();
    live("DEPLOYED");
    view.rerender(summary());
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith({ queryKey: ["app", "apps", app.id] });
    expect(screen.getByText("Saved, not deployed: Variables.")).toBeTruthy();
});

it("says why the App can't deploy, where saved changes would show", () => {
    const problem = "DATABASE_URL references db, which has no password.";
    render(
        <AppSummary
            app={app}
            vaultLink={null}
            undeployed={[]}
            problem={problem}
            tab="overview"
            onOpenTab={onOpenTab}
        />,
    );
    expect(screen.getByRole("alert").textContent).toBe(`Can't deploy: ${problem}`);
});

it("offers the way to a failed deploy only from another tab", () => {
    live("ERROR");
    const view = render(summary("deployments"));
    expect(screen.getByText("Last deploy failed.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "View" })).toBeNull();

    view.rerender(summary("overview"));
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(onOpenTab).toHaveBeenCalledWith("deployments", undefined);
    expect(mocks.refresh).not.toHaveBeenCalled();
});

it("shows an image short and its whole reference on hover", () => {
    const image = "ghcr.io/zeeli-dev/web:main-be5b342cef62213ac22c93af6aa87e4de3ae70a4";
    render(
        <AppSummary
            app={createTestApp({ domains: [], sourceType: "CONTAINER", containerImageSource: image })}
            vaultLink={null}
            tab="overview"
            onOpenTab={onOpenTab}
        />,
    );
    expect(screen.getByText("web:main-be5b342").closest("[title]")?.getAttribute("title")).toBe(image);
});

it("says where an App answers, its repository and branch, and the live Deployment's commit", () => {
    render(
        <AppSummary
            app={createTestApp({
                domains: [],
                sourceType: "GITHUB",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "web",
                gitBranch: "main",
            })}
            vaultLink={null}
            runningCommit={{
                hash: "a1b2c3d4e5f6",
                branch: "release",
                url: "https://github.com/acme/web/commit/a1b2c3d",
            }}
            tab="overview"
            onOpenTab={onOpenTab}
        />,
    );
    expect(screen.getByText("Private")).toBeTruthy();
    expect(screen.getByText("acme/web")).toBeTruthy();
    // The branch the live Deployment was built from, not one the settings moved to since.
    expect(screen.getByText("· release")).toBeTruthy();
    expect(screen.getByRole("link", { name: "a1b2c3d" }).getAttribute("href")).toBe(
        "https://github.com/acme/web/commit/a1b2c3d",
    );
});

it("gives a database its private domain, engine and Volume in place of a domain and source", () => {
    const pgData = {
        id: "v-1",
        containerMountPath: "/var/lib/postgresql",
        stackVolumeName: "pg-data",
    } as unknown as ReturnType<typeof createTestApp>["appVolumes"][number];
    render(
        <TooltipProvider>
            <AppSummary
                app={createTestApp({
                    appType: "POSTGRES",
                    domains: [],
                    containerImageSource: "postgres:18",
                    appVolumes: [pgData],
                })}
                vaultLink={null}
                serviceName="db"
                tab="overview"
                onOpenTab={onOpenTab}
            />
        </TooltipProvider>,
    );
    expect(screen.getByText("db").className).toContain("font-mono");
    expect(screen.getByText("PostgreSQL 18")).toBeTruthy();
    expect(screen.getByText("pg-data")).toBeTruthy();
    expect(screen.queryByText("Private")).toBeNull();
});
