import { act, cleanup, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import RunOutput from "./run-output";

type Answer = { output?: string; state: string; serverOffline?: boolean };

const runId = "a0000000-0000-4000-8000-000000000003";
let api = createTestApi();
const answer = ({ output = "", state, serverOffline = false }: Answer) =>
    api.answer(appContracts.getRunOutput, { output, state, serverOffline });
const reads = () => api.calls.map(({ query }) => query.since);
/** Time for the next read, whatever it answers. */
const nextRead = () => act(() => vi.advanceTimersByTimeAsync(2_000));
const show = async (first: Answer) => {
    answer(first);
    render(<RunOutput appId="web" runId={runId} />, { wrapper: api.wrapper });
    await act(() => vi.advanceTimersByTimeAsync(0));
};

beforeEach(() => {
    vi.useFakeTimers();
    api = createTestApi();
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

it("shows a run from its start to its end, each line once, and then stops reading", async () => {
    await show({ state: "WAITING" });
    expect(screen.getByText("Starting the run")).toBeTruthy();

    answer({ state: "LIVE" });
    await nextRead();
    expect(screen.getByText("No output yet")).toBeTruthy();

    answer({ state: "LIVE", output: "2026-10-20T03:00:05Z connecting\n" });
    await nextRead();
    expect(screen.getByText("connecting")).toBeTruthy();

    answer({ state: "READING" });
    await nextRead();
    expect(screen.getByText("connecting")).toBeTruthy();

    answer({ state: "ENDED", output: "2026-10-20T03:00:05Z connecting\n2026-10-20T03:00:09Z sent 3 rows" });
    await nextRead();
    expect(screen.getAllByText("connecting")).toHaveLength(1);
    expect(screen.getByRole("log").textContent).toContain("sent 3 rows");
    expect(reads()).toEqual([undefined, undefined, undefined, "2026-10-20T03:00:05Z", "2026-10-20T03:00:05Z"]);

    await nextRead();
    expect(reads()).toHaveLength(5);
});

it("says why a run without output shows none", async () => {
    await show({ state: "WAITING", serverOffline: true });
    expect(screen.getByText("Waiting for its Server")).toBeTruthy();
    answer({ state: "LIVE", serverOffline: true });
    await nextRead();
    expect(screen.getByText(/may still go on there/)).toBeTruthy();
    answer({ state: "READING", serverOffline: true });
    await nextRead();
    expect(screen.getByText(/The run ended\. Its output appears here once the Server is back/)).toBeTruthy();
    answer({ state: "READING" });
    await nextRead();
    expect(screen.getByText("Reading the output")).toBeTruthy();
    answer({ state: "ENDED" });
    await nextRead();
    expect(screen.getByText("This run printed nothing.")).toBeTruthy();
});

it("keeps the lines it has while the Server is offline or a read fails, and goes on after", async () => {
    await show({ state: "LIVE", output: "2026-10-20T03:00:05Z connecting\n" });
    answer({ state: "LIVE", serverOffline: true });
    await nextRead();
    expect(screen.getByText(/Its Server is offline/)).toBeTruthy();
    expect(screen.getByText("connecting")).toBeTruthy();

    api.answer(appContracts.getRunOutput, new ApiProblem(400, { detail: "This Server holds no such task." }));
    await nextRead();
    expect(screen.getByText(/The newest output could not be read/)).toBeTruthy();

    answer({ state: "LIVE", output: "2026-10-20T03:00:05Z connecting\n2026-10-20T03:00:06Z connected\n" });
    await nextRead();
    expect(screen.queryByText(/could not be read|offline/)).toBeNull();
    expect(screen.getAllByText("connecting")).toHaveLength(1);
    expect(screen.getByText("connected")).toBeTruthy();
});

it("says why the output cannot be read when there is none to show", async () => {
    api.answer(appContracts.getRunOutput, new ApiProblem(400, { detail: "This Server holds no such task." }));
    render(<RunOutput appId="web" runId={runId} />, { wrapper: api.wrapper });
    expect(screen.getByText("Loading the output")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("The output could not be read")).toBeTruthy();
});
