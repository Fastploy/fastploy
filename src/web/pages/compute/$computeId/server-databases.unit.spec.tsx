import { cleanup, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { computeContracts } from "@/shared/contracts/app/compute";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import { ServerDatabases } from "./server-databases";

afterEach(cleanup);

const database = (name: string, serverName: string, moving = false) => ({
    id: name,
    name,
    projectId: "project-1",
    projectName: "Shop",
    environmentId: "environment-1",
    environmentName: "production",
    serverName,
    volumeId: `volume-${name}`,
    moving,
});

function show(roles: string[]) {
    const api = createTestApi();
    api.answer(computeContracts.listComputeDatabases, [
        database("orders", "server-a"),
        database("stock", "server-a", true),
        database("users", "server-b"),
    ]);
    const routing = createTestRouter("/compute/compute-1");
    render(<ServerDatabases computeId="compute-1" server={{ name: "server-a", roles } as ComputeServerModel} />, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>{children}</api.wrapper>
            </routing.wrapper>
        ),
    });
}

it("lists the Server's databases with Move, and says which one moves", async () => {
    show(["general", "database"]);
    expect((await screen.findByRole("button", { name: "Move orders" })).textContent).toBe("Move");
    expect(screen.getByRole("button", { name: "Moving stock" }).textContent).toBe("Moving…");
    expect(screen.queryByText("users")).toBeNull();
});

it("offers the databases of the other Servers on a Database Server", async () => {
    show(["database"]);
    expect(await screen.findByText("Databases on other Servers")).toBeTruthy();
    expect(screen.getByText("Shop · production · on server-b")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move users" })).toBeTruthy();
});
