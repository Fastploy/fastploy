import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReplicaInfoModel } from "@/shared/model/replica-info.model";

const mocks = vi.hoisted(() => ({ replicas: undefined as ReplicaInfoModel[] | undefined }));
vi.mock("@/web/lib/hooks/use-live-replicas", () => ({ useLiveReplicas: () => ({ data: mocks.replicas }) }));
vi.mock("./shell-session", () => ({
    default: ({ replicaId, lead }: { replicaId: string; lead?: React.ReactNode }) => (
        <div>
            {lead}
            <p>shell in {replicaId}</p>
        </div>
    ),
}));

import { ShellDialog } from "./shell-dialog";
import { shellReplica } from "./shell-replica.utils";

const replica = (replicaId: string, patch: Partial<ReplicaInfoModel> = {}): ReplicaInfoModel => ({
    replicaId,
    serverName: "compute-1",
    phase: "RUNNING",
    ready: true,
    draining: false,
    restarts: 0,
    serverReach: "CONNECTED",
    ...patch,
});

describe("shellReplica", () => {
    it("takes the Replica asked for while it runs, else one that serves traffic, else one that runs", () => {
        const starting = replica("r-starting", { ready: false });
        const draining = replica("r-draining", { draining: true });
        const serving = replica("r-serving");
        const offline = replica("r-offline", { serverReach: "UNREACHABLE" });
        expect(shellReplica([starting, draining, serving], "r-draining")).toBe(draining);
        expect(shellReplica([starting, draining, serving, offline], "r-offline")).toBe(serving);
        expect(shellReplica([starting, draining])).toBe(starting);
        expect(shellReplica([offline, replica("r-pending", { phase: "PENDING" })])).toBeUndefined();
    });
});

describe("ShellDialog", () => {
    afterEach(cleanup);
    const open = () => {
        const view = render(
            <ShellDialog appId="app-1" appName="api">
                <button type="button">Open shell</button>
            </ShellDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Open shell" }));
        return view;
    };

    it("opens straight into a shell in the App's one Replica, with nothing to choose", async () => {
        mocks.replicas = [replica("r-1")];
        open();
        expect(await screen.findByText("shell in r-1")).toBeTruthy();
        expect(screen.getByRole("dialog", { name: "Shell" })).toBeTruthy();
        expect(screen.queryByRole("combobox")).toBeNull();
    });

    it("offers the other running Replicas when there are several", async () => {
        mocks.replicas = [replica("r-1"), replica("r-2", { serverName: "compute-2" })];
        open();
        expect(await screen.findByText("shell in r-1")).toBeTruthy();
        expect(screen.getByRole("combobox", { name: "Replica: Replica 1 · compute-1" })).toBeTruthy();
    });

    it("keeps an open shell in its Replica when a poll no longer lists it, or lists another first", async () => {
        mocks.replicas = [replica("r-1"), replica("r-2")];
        const view = open();
        expect(await screen.findByText("shell in r-1")).toBeTruthy();
        mocks.replicas = [replica("r-3"), replica("r-2")];
        view.rerender(
            <ShellDialog appId="app-1" appName="api">
                <button type="button">Open shell</button>
            </ShellDialog>,
        );
        expect(screen.getByText("shell in r-1")).toBeTruthy();
        expect(screen.getByRole("combobox", { name: "Replica: Replica no longer running" })).toBeTruthy();
    });

    it("says when the App has no running Replica", () => {
        mocks.replicas = [replica("r-1", { phase: "PENDING" })];
        open();
        expect(screen.getByText("No running Replica")).toBeTruthy();
    });
});
