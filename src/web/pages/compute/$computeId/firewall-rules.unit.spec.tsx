import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { securityContracts } from "@/shared/contracts/app/security";
import type { ComputeLockdownView } from "@/shared/model/compute-lockdown.model";
import type { ServerSecurityView } from "@/shared/model/server-security.model";

const mocks = vi.hoisted(() => ({
    fromMutation: vi.fn(),
    confirm: vi.fn(),
    myAddress: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
}));

import FirewallRules from "./firewall-rules";
import { callsTo, renderWithApi } from "./security-test.utils";

let api: ReturnType<typeof renderWithApi>["api"];
/** The rules, with every change accepted and the visitor's address from `mocks.myAddress`. */
function render(ui: ReactElement) {
    ({ api } = renderWithApi(ui, (test) => {
        test.answer(securityContracts.addFirewallRule, undefined);
        test.answer(securityContracts.removeFirewallRule, undefined);
        test.answer(securityContracts.getMyAddress, () => mocks.myAddress());
    }));
}
const added = () => callsTo(api, securityContracts.addFirewallRule).map(({ params, body }) => ({ params, body }));

const view = (overrides: Partial<ComputeLockdownView> = {}): ComputeLockdownView => ({
    lockdown: "STANDARD",
    servers: [],
    rules: [
        {
            id: "web-traffic",
            locked: true,
            label: "Web traffic",
            protocols: "TCP",
            ports: "80, 443",
            source: null,
            nodeId: null,
            serverName: null,
            expiresAt: null,
        },
        {
            id: "rule-1",
            locked: false,
            label: "SSH",
            protocols: "TCP",
            ports: "22",
            source: null,
            nodeId: null,
            serverName: null,
            expiresAt: null,
        },
        {
            id: "rule-2",
            locked: false,
            label: "Postgres for the office",
            protocols: "TCP",
            ports: "5432",
            source: "203.0.113.0/24",
            nodeId: "node-1",
            serverName: "test-bed-1",
            expiresAt: "2026-10-23T12:42:00.000Z",
        },
    ],
    serverOptions: [{ id: "node-1", name: "test-bed-1" }],
    ...overrides,
});

beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("lists the Organization's own rules, with Fastploy's locked ones folded, and who may connect and where", () => {
    render(<FirewallRules computeId="compute-1" reported={[]} view={view()} />);

    expect(screen.getByText("Opened by Fastploy")).toBeTruthy();
    expect(screen.queryByText("Web traffic")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Opened by Fastploy/ }));
    expect(screen.getByLabelText("Locked")).toBeTruthy();
    expect(screen.getByText("Web traffic")).toBeTruthy();
    expect(screen.getByText("203.0.113.0/24")).toBeTruthy();
    expect(screen.getAllByText("Anyone")).toHaveLength(2);
    expect(screen.getByText("test-bed-1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove Web traffic" })).toBeNull();
    // The columns say what each value is.
    expect(screen.getByText("Allowed from")).toBeTruthy();
    expect(screen.getByText("Servers")).toBeTruthy();
    expect(screen.getByText("Open for")).toBeTruthy();
    expect(screen.queryByText("Lockdown is off, so these rules do nothing.")).toBeNull();
    cleanup();

    render(<FirewallRules computeId="compute-1" reported={[]} view={view({ lockdown: "OFF" })} />);
    expect(screen.getByText("Lockdown is off, so these rules do nothing.")).toBeTruthy();
});

it("removes a rule after confirming", async () => {
    render(<FirewallRules computeId="compute-1" reported={[]} view={view()} />);

    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Remove SSH" }));
    });
    expect(callsTo(api, securityContracts.removeFirewallRule)).toHaveLength(0);

    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Remove Postgres for the office" }));
    });
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({ description: "Port 5432 (TCP) closes on test-bed-1." }),
    );
    await waitFor(() =>
        expect(
            callsTo(api, securityContracts.removeFirewallRule).map(({ params, body }) => ({ params, body })),
        ).toEqual([{ params: { computeId: "compute-1" }, body: { ruleId: "rule-2" } }]),
    );
});

it("adds a rule for every Server, warning before a database port faces the whole internet", async () => {
    render(<FirewallRules computeId="compute-1" reported={[]} view={view()} />);
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));

    fireEvent.change(screen.getByPlaceholderText("5432 or 30000-30100"), { target: { value: "5432" } });
    expect(await screen.findByText("Database or remote-desktop port. Limit it to your own addresses.")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("Anyone, or 203.0.113.0/24"), { target: { value: "198.51.100.7" } });
    expect(screen.queryByText("Database or remote-desktop port. Limit it to your own addresses.")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Postgres for the office"), { target: { value: "Office" } });

    await act(async () => {
        fireEvent.click(screen.getAllByRole("button", { name: "Add rule" }).at(-1) as HTMLElement);
    });

    await waitFor(() =>
        expect(added()).toEqual([
            {
                params: { computeId: "compute-1" },
                body: {
                    ports: "5432",
                    protocol: "TCP",
                    source: "198.51.100.7",
                    nodeId: "",
                    description: "Office",
                    keepOpen: "ALWAYS",
                },
            },
        ]),
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Firewall rule added"));
});

it("shows five rules, then all of them on request", () => {
    const rules = Array.from({ length: 11 }, (_, index) => ({
        ...view().rules[1],
        id: `rule-${index}`,
        label: `Rule ${index}`,
    }));
    render(<FirewallRules computeId="compute-1" reported={[]} view={view({ rules })} />);
    expect(screen.getAllByText(/^Rule \d+$/)).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Show all 11 rules" }));
    expect(screen.getAllByText(/^Rule \d+$/)).toHaveLength(11);
});

const reportedServer = (overrides: Partial<ServerSecurityView> = {}): ServerSecurityView => ({
    nodeId: "node-1",
    name: "test-bed-1",
    publicIpv4: "203.0.113.10",
    status: "REPORTED",
    install: null,
    receivedAt: "2026-10-23T11:00:00.000Z",
    scannedAt: "2026-10-23T11:00:00.000Z",
    openTcpPorts: [80, 443, 30432],
    ssh: "OFF",
    checking: false,
    score: 100,
    state: "PROTECTED",
    findings: [],
    summary: null,
    ...overrides,
});

describe("what the rules do on the Servers", () => {
    beforeEach(() => vi.useFakeTimers({ now: new Date("2026-10-23T12:00:00Z"), toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    it("says when a temporary rule closes, and that SSH is off behind the rule for port 22", () => {
        render(<FirewallRules computeId="compute-1" view={view()} reported={[reportedServer()]} />);
        const closes = screen.getByText("in 42 minutes");
        expect(closes.parentElement?.textContent).toBe("Closes in 42 minutes");
        expect(closes.getAttribute("title")).toBe("23 Oct 2026, 12:42 UTC");
        expect(screen.getByText("SSH is off on test-bed-1, so nothing answers on port 22.")).toBeTruthy();
    });

    it("calls a rule past its time closing, since the Servers already dropped it", () => {
        vi.setSystemTime(new Date("2026-10-23T12:43:00Z"));
        render(<FirewallRules computeId="compute-1" view={view()} reported={[reportedServer({ ssh: null })]} />);
        expect(screen.getByText("Closing…")).toBeTruthy();
        expect(screen.queryByText(/SSH is off/)).toBeNull();
    });
});

it("keeps a new rule open for the time chosen", async () => {
    render(<FirewallRules computeId="compute-1" reported={[]} view={view()} />);
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    fireEvent.change(screen.getByPlaceholderText("5432 or 30000-30100"), { target: { value: "22" } });
    expect(screen.getByText("Keep open")).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "Keep open" }));
    await act(async () => fireEvent.click(await screen.findByRole("option", { name: "1 hour" })));

    await act(async () => {
        fireEvent.click(screen.getAllByRole("button", { name: "Add rule" }).at(-1) as HTMLElement);
    });
    await waitFor(() => expect(added()[0]?.body).toEqual(expect.objectContaining({ ports: "22", keepOpen: "HOUR" })));
});

it("fills in the visitor's address, noting that an IPv6 one may not be what the Server sees", async () => {
    render(<FirewallRules computeId="compute-1" reported={[]} view={view()} />);
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    const source = screen.getByPlaceholderText("Anyone, or 203.0.113.0/24") as HTMLInputElement;
    const note = "This is your IPv6 address. If the Server sees your IPv4 address, add a rule for it too.";

    mocks.myAddress.mockReturnValueOnce({ address: "2001:db8::7" });
    fireEvent.click(screen.getByRole("button", { name: "My address" }));
    await waitFor(() => expect(source.value).toBe("2001:db8::7"));
    expect(screen.getByText(note)).toBeTruthy();

    // Typing over it is no longer that address.
    fireEvent.change(source, { target: { value: "2001:db8::8" } });
    expect(screen.queryByText(note)).toBeNull();

    mocks.myAddress.mockReturnValueOnce({ address: "203.0.113.7" });
    fireEvent.click(screen.getByRole("button", { name: "My address" }));
    await waitFor(() => expect(source.value).toBe("203.0.113.7"));
    expect(screen.queryByText(note)).toBeNull();

    mocks.myAddress.mockReturnValueOnce(
        new ApiProblem(400, { detail: "Fastploy can't see your address. Enter it yourself." }),
    );
    fireEvent.click(screen.getByRole("button", { name: "My address" }));
    await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith("Fastploy can't see your address. Enter it yourself."),
    );
    expect(source.value).toBe("203.0.113.7");
});
