import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import type { ComputeSecurityView, ServerSecurityView } from "@/shared/model/server-security.model";

const mocks = vi.hoisted(() => ({ fromMutation: vi.fn() }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));

import { Loaded, useComputeSecurity } from "./security-queries";
import SecuritySummary from "./security-summary";
import { callsTo, computeSecurity, renderWithApi } from "./security-test.utils";

/** The summary as the Security tab shows it, from the Compute's security reads. */
function ComputeFindings({ computeId }: { computeId: string }) {
    const query = useComputeSecurity(computeId);
    return <Loaded query={query}>{({ security }) => <SecuritySummary computeId={computeId} view={security} />}</Loaded>;
}

/** The summary with a Compute whose security reads say `security`, so its own polling has an answer. */
const render = (ui: ReactElement, security: Partial<ComputeSecurityView> = {}) =>
    renderWithApi(ui, (api) => api.answer(securityContracts.getComputeSecurity, computeSecurity({ security })));

const server = (overrides: Partial<ServerSecurityView>): ServerSecurityView => ({
    nodeId: "node-1",
    name: "test-bed-1",
    publicIpv4: null,
    status: "REPORTED",
    install: null,
    receivedAt: null,
    scannedAt: null,
    openTcpPorts: null,
    ssh: null,
    checking: false,
    score: 100,
    state: "PROTECTED",
    findings: [],
    summary: null,
    ...overrides,
});

const view = (overrides: Partial<ComputeSecurityView> = {}): ComputeSecurityView => ({
    servers: [server({ receivedAt: "2026-09-25T11:00:00.000Z" }), server({ receivedAt: "2026-09-25T11:50:00.000Z" })],
    score: 46,
    state: "NEEDS_ATTENTION",
    counts: { critical: 1, high: 3, medium: 0, low: 2 },
    ...overrides,
});

beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00Z"), toFake: ["Date"] });
    mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
});

it("shows the score, the state, each severity found, and when the newest report arrived", () => {
    render(<SecuritySummary computeId="compute-1" view={view()} />);

    expect(screen.getByText("Servers")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("46")).toBeTruthy();
    expect(screen.getByText("Needs attention")).toBeTruthy();
    expect(screen.getByText("1 critical")).toBeTruthy();
    expect(screen.getByText("3 high")).toBeTruthy();
    expect(screen.getByText("2 low")).toBeTruthy();
    expect(screen.queryByText("0 medium")).toBeNull();
    const checked = screen.getByText("10 minutes ago");
    expect(checked.parentElement?.textContent).toBe("Checked 10 minutes ago");
    expect(checked.getAttribute("title")).toMatch(/ UTC$/);
});

it("waits for the first reports without a score", () => {
    render(
        <SecuritySummary
            computeId="compute-1"
            view={view({
                servers: [server({ status: "WAITING" })],
                score: null,
                state: null,
                counts: { critical: 0, high: 0, medium: 0, low: 0 },
            })}
        />,
    );

    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.getByText("Waiting for reports")).toBeTruthy();
    expect(screen.getByText("None")).toBeTruthy();
});

it("asks every Server for a check, then reads the Security again until the answers arrive", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00Z"), shouldAdvanceTime: true });
    let checking = false;
    const { api } = renderWithApi(<ComputeFindings computeId="compute-1" />, (test) => {
        test.answer(securityContracts.getComputeSecurity, () =>
            computeSecurity({ security: view({ servers: [server({ checking })] }) }),
        );
        test.answer(securityContracts.requestSecurityCheck, () => {
            checking = true;
            return undefined;
        });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));
    await waitFor(() => expect(screen.getByText("Checking…")).toBeTruthy());
    expect(callsTo(api, securityContracts.requestSecurityCheck)[0]?.params).toEqual({ computeId: "compute-1" });
    expect((screen.getByRole("button", { name: "Check now" }) as HTMLButtonElement).disabled).toBe(true);

    checking = false;
    const reads = callsTo(api, securityContracts.getComputeSecurity).length;
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
    expect(callsTo(api, securityContracts.getComputeSecurity).length).toBeGreaterThan(reads);

    const settled = callsTo(api, securityContracts.getComputeSecurity).length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(callsTo(api, securityContracts.getComputeSecurity)).toHaveLength(settled);
});

it("shows what the outside scans reached, one line when the Servers agree", () => {
    const scanned = { publicIpv4: "203.0.113.10", scannedAt: "2026-09-25T11:00:00.000Z" };
    render(
        <SecuritySummary
            computeId="compute-1"
            view={view({
                servers: [
                    server({ ...scanned, openTcpPorts: [80, 443, 30432] }),
                    server({ ...scanned, nodeId: "node-2", name: "test-bed-2", openTcpPorts: [80, 443, 30432] }),
                ],
            })}
        />,
    );
    expect(screen.getByText("Open from the internet")).toBeTruthy();
    expect(screen.getByText("80, 443, 30432")).toBeTruthy();
    expect(screen.queryByText(/ on test-bed/)).toBeNull();
    cleanup();

    render(
        <SecuritySummary
            computeId="compute-1"
            view={view({
                servers: [
                    server({ ...scanned, openTcpPorts: [80, 443] }),
                    server({ ...scanned, nodeId: "node-2", name: "test-bed-2", openTcpPorts: [22, 80, 443] }),
                ],
            })}
        />,
    );
    expect(screen.getByText("22, 80, 443")).toBeTruthy();
    expect(screen.getByText("on test-bed-2")).toBeTruthy();
});

it("says what it cannot vouch for yet: old Fastploy OS, no report, no public address, no scan", () => {
    render(
        <SecuritySummary
            computeId="compute-1"
            view={view({
                servers: [
                    server({ name: "old", status: "UPDATE_AGENT" }),
                    server({ nodeId: "node-2", name: "fresh", publicIpv4: "203.0.113.11" }),
                ],
            })}
        />,
    );
    expect(screen.getByText("Waiting for a Fastploy OS update")).toBeTruthy();
    expect(screen.getByText("Behind NAT or without a public address, so not scanned from outside")).toBeTruthy();
    expect(screen.getByText("Not scanned from outside yet")).toBeTruthy();
    expect(screen.getByText("fresh")).toBeTruthy();
    expect(screen.queryByText("Open from the internet")).toBeNull();
});

it("waits for a Server to join before showing anything", () => {
    render(<SecuritySummary computeId="compute-1" view={view({ servers: [], score: null, state: null })} />);
    expect(screen.getByText("No Servers yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
});
