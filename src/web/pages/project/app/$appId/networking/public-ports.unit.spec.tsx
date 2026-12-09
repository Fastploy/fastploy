import { cleanup, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";
import PublicPortsCard from "./public-ports";

vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: () => void }) => unknown) =>
        selector({ openConfirmDialog: vi.fn() }),
}));

let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: api.wrapper });
afterEach(cleanup);

const now = new Date(0);
const exposure = (id: string, publicPort: number, protocol: string, keepClientAddress = false) => ({
    id,
    appId: "app-1",
    computeId: "compute-1",
    port: 7880,
    publicPort,
    protocol,
    keepClientAddress,
    createdAt: now,
    updatedAt: now,
});
const live = (url: string) => ({ url, status: "ACTIVE", message: null, pending: false });

it("shows each port's public number with every entrance's address to copy", async () => {
    api = createTestApi();
    api.answer(appContracts.listAppPortAddresses, [
        live("tcp://198.51.100.1:41234"),
        live("tcp://198.51.100.2:41234"),
        live("udp://198.51.100.1:30882"),
    ]);
    const app = createTestApp({
        publicPorts: [
            exposure("e1", 41234, "TCP"),
            exposure("e2", 30882, "UDP", true),
            exposure("e3", 30883, "UDP", true),
        ],
    } as never);
    render(<PublicPortsCard app={app} readonly={false} />);

    expect(await screen.findByText("tcp://198.51.100.1:41234")).toBeTruthy();
    expect(screen.getByText("tcp://198.51.100.2:41234")).toBeTruthy();
    expect(screen.getByText("udp://198.51.100.1:30882")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Copy address" })).toHaveLength(3);
    // A port that keeps the client's address answers only where a Replica runs.
    expect(screen.getByText("Answers once a Replica runs on a Web traffic Server")).toBeTruthy();
});
