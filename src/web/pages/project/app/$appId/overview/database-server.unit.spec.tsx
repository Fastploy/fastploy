import { cleanup, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import type { OutputOf } from "@/shared/api/client";
import { appDatabaseContracts } from "@/shared/contracts/app/app-database";
import { DatabaseServer } from "./database-server";

afterEach(cleanup);

type Answer = OutputOf<typeof appDatabaseContracts.getDatabaseServer>;

const placed: Answer = {
    server: { id: "server-a", name: "server-a" },
    volumeId: "volume-1",
    moving: false,
    chosenServerId: null,
    choices: null,
};
const choice = (name: string) => ({
    id: name,
    name,
    dedicated: false,
    refusal: null,
    freeCpuMillis: 2000,
    freeMemoryBytes: 4 * 1024 ** 3,
    freeVolumeBytes: 40 * 1024 ** 3,
});

function show(answer: Answer, readonly = false) {
    const api = createTestApi();
    api.answer(appDatabaseContracts.getDatabaseServer, answer);
    render(<DatabaseServer appId="app-1" appName="orders" readonly={readonly} />, { wrapper: api.wrapper });
}

it.each([
    ["Move", false],
    ["Moving…", true],
])("names the database's Server with %s", async (label, moving) => {
    show({ ...placed, moving });
    expect(await screen.findByText("server-a")).toBeTruthy();
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
});

it("offers no move to someone who can only read", async () => {
    show(placed, true);
    expect(await screen.findByText("server-a")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
});

it("asks for the Server until the first deploy makes the database on one", async () => {
    const servers = [choice("server-a"), choice("server-b")];
    show({ ...placed, server: null, volumeId: null, choices: { automaticId: "server-a", servers } });
    expect(await screen.findByRole("combobox", { name: /Server/ })).toBeTruthy();
});
