import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { securityContracts } from "@/shared/contracts/app/security";
import type { ServerTerminalSessionView, ServerTerminalView } from "@/shared/model/server-terminal.model";

const mocks = vi.hoisted(() => ({
    fromMutation: vi.fn(),
    toastError: vi.fn(),
    open: vi.fn(),
    setEnabled: vi.fn(),
    getRecording: vi.fn(),
    write: vi.fn(),
    terminalOptions: vi.fn(),
    dispose: vi.fn(),
    createObjectURL: vi.fn(() => "blob:recording"),
    revokeObjectURL: vi.fn(),
    click: vi.fn(),
}));
vi.mock("./server-terminal", () => ({
    default: function ServerTerminal({ sessionId, serverName }: { sessionId: string; serverName: string }) {
        return (
            <p>
                Live terminal {sessionId} on {serverName}
            </p>
        );
    },
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@xterm/xterm", () => ({
    Terminal: class {
        constructor(options: unknown) {
            mocks.terminalOptions(options);
        }
        loadAddon() {}
        open() {}
        write = mocks.write;
        dispose = mocks.dispose;
    },
}));
vi.mock("@xterm/addon-fit", () => ({
    FitAddon: class {
        fit() {}
    },
}));

import { recordingOutput } from "./compute-detail.utils";
import { callsTo, renderWithApi } from "./security-test.utils";
import TerminalSessions, { OpenTerminalButton } from "./terminal-sessions";

let api: ReturnType<typeof renderWithApi>["api"];
/** The component, with the terminal routes answering through `mocks`. */
function render(ui: ReactElement) {
    ({ api } = renderWithApi(ui, (test) => {
        test.answer(securityContracts.openServerTerminal, () => mocks.open());
        test.answer(securityContracts.setServerTerminalEnabled, () => mocks.setEnabled());
        test.answer(securityContracts.getServerTerminalRecording, () => mocks.getRecording());
    }));
}
const sent = (contract: unknown) => callsTo(api, contract).map(({ params, body }) => ({ params, body }));

// The page loads the recording player only when a recording opens. Loading it first keeps that from depending on how
// fast a busy CI machine compiles it, which the default one-second wait did not always cover.
beforeAll(async () => {
    await import("./recording-view");
});

const ended: ServerTerminalSessionView = {
    id: "session-1",
    serverName: "test-bed-1",
    userEmail: "owner@example.com",
    reason: "Check why the disk is filling up",
    state: "ENDED",
    endReason: "The browser closed the terminal.",
    createdAt: "2026-09-25T09:00:00.000Z",
    startedAt: "2026-09-25T09:00:05.000Z",
    endedAt: "2026-09-25T09:12:05.000Z",
    hasRecording: true,
    recordingTruncated: true,
};

const view = (overrides: Partial<ServerTerminalView> = {}): ServerTerminalView => ({
    enabled: true,
    servers: [
        { id: "node-1", name: "test-bed-1" },
        { id: "node-2", name: "test-bed-2" },
    ],
    sessions: [
        ended,
        {
            ...ended,
            id: "session-2",
            serverName: "test-bed-2",
            state: "ACTIVE",
            endReason: null,
            endedAt: null,
            hasRecording: false,
            recordingTruncated: false,
        },
        {
            ...ended,
            id: "session-3",
            state: "PENDING",
            startedAt: null,
            endedAt: null,
            endReason: null,
            hasRecording: false,
        },
        { ...ended, id: "session-4", endedAt: "2026-09-25T09:00:30.000Z", hasRecording: false },
        { ...ended, id: "session-5", endedAt: "2026-09-25T09:01:05.000Z", hasRecording: false },
    ],
    ...overrides,
});

const cast = [
    JSON.stringify({ version: 2, width: 80, height: 24 }),
    JSON.stringify([0.1, "o", "root@test-bed-1:~# "]),
    JSON.stringify([0.5, "r", "100x30"]),
    "not json",
    JSON.stringify([1.2, "o", "df -h\r\n"]),
    "",
].join("\n");

describe("TerminalSessions", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.fromMutation.mockImplementation((run: () => Promise<unknown>) => run());
        mocks.setEnabled.mockReturnValue(undefined);
        vi.stubGlobal(
            "URL",
            class extends URL {
                static override createObjectURL = mocks.createObjectURL;
                static override revokeObjectURL = mocks.revokeObjectURL;
            },
        );
        vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(mocks.click);
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("lists each session with who opened it, why, how long it ran and how it ended", () => {
        render(<TerminalSessions computeId="compute-1" view={view()} />);
        expect(screen.getAllByText("Check why the disk is filling up")).toHaveLength(3);
        fireEvent.click(screen.getByRole("button", { name: "Show all 5 sessions" }));
        expect(screen.getAllByText("Check why the disk is filling up")).toHaveLength(5);
        expect(screen.getByText("12 min")).toBeTruthy();
        expect(screen.getByText("Under 1 min")).toBeTruthy();
        expect(screen.getByText("1 min")).toBeTruthy();
        expect(screen.getAllByText("owner@example.com · The browser closed the terminal.")).toHaveLength(3);
        expect(screen.getByText("owner@example.com · Open")).toBeTruthy();
        expect(screen.getByText("owner@example.com · Connecting")).toBeTruthy();
        expect(screen.getAllByText("Live")).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: "Recording" })).toHaveLength(1);
    });

    it("turns the terminal off, and opens one here only while it is on", async () => {
        render(<TerminalSessions computeId="compute-1" view={view()} />);
        expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("switch", { name: "Allow the Server terminal" })));
        await waitFor(() =>
            expect(sent(securityContracts.setServerTerminalEnabled)).toEqual([
                { params: { computeId: "compute-1" }, body: { enabled: false } },
            ]),
        );

        cleanup();
        render(<TerminalSessions computeId="compute-1" view={view({ enabled: false, sessions: [] })} />);
        expect(screen.getByText("No terminal sessions yet")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
    });

    it("asks which Server when the terminal can open on more than one", async () => {
        mocks.open.mockReturnValue({ sessionId: "session-9" });
        render(<OpenTerminalButton computeId="compute-1" servers={view().servers} />);
        fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
        expect(screen.getByRole("heading", { name: "Open a terminal" })).toBeTruthy();
        expect(screen.getByLabelText("Server").textContent).toBe("test-bed-1");
        fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Restart the stuck shim" } });
        fireEvent.change(screen.getByLabelText("Authenticator code"), { target: { value: "123456" } });
        await act(async () =>
            fireEvent.click(screen.getAllByRole("button", { name: "Open terminal" }).at(-1) as HTMLElement),
        );
        await waitFor(() =>
            expect(sent(securityContracts.openServerTerminal)[0]?.body).toEqual(
                expect.objectContaining({ serverId: "node-1" }),
            ),
        );
    });

    it("asks for a reason and a code, then shows the live terminal on its Server", async () => {
        mocks.open.mockReturnValue({ sessionId: "session-9" });
        render(<OpenTerminalButton computeId="compute-1" servers={[{ id: "node-2", name: "test-bed-2" }]} />);
        fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
        expect(screen.getByRole("heading", { name: "Terminal on test-bed-2" })).toBeTruthy();
        expect(screen.getByText("Give a reason and your authenticator code.")).toBeTruthy();

        const submit = screen.getAllByRole("button", { name: "Open terminal" }).at(-1) as HTMLElement;
        await act(async () => fireEvent.click(submit));
        expect(await screen.findByText("Give a reason of at least 8 characters.")).toBeTruthy();
        expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeTruthy();
        expect(mocks.open).not.toHaveBeenCalled();

        fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Restart the stuck shim" } });
        fireEvent.change(screen.getByLabelText("Authenticator code"), { target: { value: "123456" } });
        await act(async () => fireEvent.click(submit));

        expect(await screen.findByText("Live terminal session-9 on test-bed-2")).toBeTruthy();
        expect(sent(securityContracts.openServerTerminal)).toEqual([
            {
                params: { computeId: "compute-1" },
                body: { reason: "Restart the stuck shim", code: "123456", serverId: "node-2" },
            },
        ]);

        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        await waitFor(() => expect(screen.queryByText(/Live terminal/)).toBeNull());
    });

    it("shows why a terminal did not open next to the code", async () => {
        mocks.open.mockReturnValue(new ApiProblem(400, { detail: "That authenticator code is not valid." }));
        render(<OpenTerminalButton computeId="compute-1" servers={[{ id: "node-1", name: "test-bed-1" }]} />);
        fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
        fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Restart the stuck shim" } });
        fireEvent.change(screen.getByLabelText("Authenticator code"), { target: { value: "000000" } });
        await act(async () =>
            fireEvent.click(screen.getAllByRole("button", { name: "Open terminal" }).at(-1) as HTMLElement),
        );
        expect(await screen.findByText("That authenticator code is not valid.")).toBeTruthy();

        mocks.open.mockReturnValue(new ApiProblem(500, {}));
        await act(async () =>
            fireEvent.click(screen.getAllByRole("button", { name: "Open terminal" }).at(-1) as HTMLElement),
        );
        expect(await screen.findByText("Something failed on our side. Try again.")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByLabelText("Reason")).toBeNull());
    });

    it("replays a recording's output and downloads it as a cast file", async () => {
        mocks.getRecording.mockReturnValue({ recording: cast });
        render(<TerminalSessions computeId="compute-1" view={view()} />);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Recording" })));

        expect(await screen.findByRole("heading", { name: "Session on test-bed-1" })).toBeTruthy();
        expect(sent(securityContracts.getServerTerminalRecording)).toEqual([
            { params: { computeId: "compute-1" }, body: { sessionId: "session-1" } },
        ]);
        expect(screen.getByText(/The recording stops at 5 MB of output\./)).toBeTruthy();
        // xterm loads with the player, only once a recording opens.
        await waitFor(() =>
            expect(mocks.terminalOptions).toHaveBeenCalledWith(expect.objectContaining({ disableStdin: true })),
        );
        expect(mocks.write.mock.calls).toEqual([["root@test-bed-1:~# "], ["df -h\r\n"]]);

        fireEvent.click(screen.getByRole("button", { name: "Download" }));
        expect(mocks.click).toHaveBeenCalled();
        expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:recording");

        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        await waitFor(() => expect(mocks.dispose).toHaveBeenCalled());
    });

    it("says when a recording cannot load", async () => {
        mocks.getRecording.mockReturnValueOnce(new ApiProblem(400, { detail: "This session has no recording." }));
        mocks.getRecording.mockReturnValueOnce(new ApiProblem(500, {}));
        render(<TerminalSessions computeId="compute-1" view={view()} />);
        fireEvent.click(screen.getByRole("button", { name: "Recording" }));
        await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
        await waitFor(() =>
            expect(screen.getByRole("button", { name: "Recording" })).toHaveProperty("disabled", false),
        );
        fireEvent.click(screen.getByRole("button", { name: "Recording" }));
        await waitFor(() =>
            expect(mocks.toastError.mock.calls).toEqual([
                ["This session has no recording."],
                ["Something failed on our side. Try again."],
            ]),
        );
    });

    it("reads only the output events of a recording", () => {
        expect(recordingOutput(cast)).toEqual(["root@test-bed-1:~# ", "df -h\r\n"]);
    });
});
