import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider,
} from "@tanstack/react-router";
import { screen, waitFor } from "@testing-library/react";
import { operatorMe, renderConsole } from "@/__tests__/operator-console-test.utils";
import OperatorLayout from "./layout";

/** The layout as a route, with the page "Console" inside it. */
function consoleRouter() {
    const root = createRootRoute({ component: OperatorLayout });
    const page = createRoute({ getParentRoute: () => root, path: "/", component: () => <p>Console</p> });
    return createRouter({
        routeTree: root.addChildren([page]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
    });
}

const render = (me: ReturnType<typeof operatorMe>) =>
    renderConsole(<RouterProvider router={consoleRouter()} />, { me });

it("shows one read-only notice: the role's, or else the missing 2FA", async () => {
    let { view } = render(operatorMe({ platformRole: "platform_auditor", twoFactorEnabled: false }));
    expect(await screen.findByText("Read-only: your platform role can't make changes.")).toBeTruthy();
    expect(screen.queryByText("Turn on 2FA")).toBeNull();
    view.unmount();

    ({ view } = render(operatorMe({ platformRole: "platform_owner", twoFactorEnabled: false })));
    expect(await screen.findByText("Turn on 2FA")).toBeTruthy();
    expect(screen.queryByText(/your platform role/)).toBeNull();
    view.unmount();

    render(operatorMe({ platformRole: "platform_owner" }));
    expect(await screen.findByText("Console")).toBeTruthy();
    expect(screen.queryByText(/Read-only/)).toBeNull();
});

it("shows No access to someone without a platform role", async () => {
    render(operatorMe({ platformRole: null }));
    await waitFor(() => expect(screen.getByText("No access")).toBeTruthy());
    expect(screen.queryByText("Console")).toBeNull();
});
