import { cleanup, render, screen } from "@testing-library/react";
import type { ServerSecuritySummary, ServerSecurityView } from "@/shared/model/server-security.model";
import ServerSecurityDetails, { ServerFindings } from "./server-security-details";

const summary: ServerSecuritySummary = {
    os: "Ubuntu 26.04.1 LTS",
    kernel: "7.0.0-34-generic",
    uptimeSeconds: 3 * 86_400 + 5,
    securityUpdates: 2,
    otherUpdates: 5,
    automaticUpdates: true,
    restartRequired: true,
    sshActive: true,
    sshPasswordLogin: true,
    firewall: false,
    openTcpPorts: [
        { port: 80, purpose: "Web traffic" },
        { port: 111, purpose: null },
        { port: 443, purpose: "Web traffic" },
        { port: 5432, purpose: "Public PostgreSQL: db (Production)" },
    ],
    publicListeners: [
        { protocol: "tcp", port: 111, processes: ["rpcbind", "systemd"] },
        { protocol: "udp", port: 51820, processes: [] },
    ],
};

const server = (overrides: Partial<ServerSecurityView> = {}): ServerSecurityView => ({
    nodeId: "node-1",
    name: "test-bed-1",
    publicIpv4: "203.0.113.10",
    status: "REPORTED",
    install: null,
    receivedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    scannedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    openTcpPorts: [80, 111, 443],
    ssh: "KEYS_ONLY",
    checking: false,
    score: 88,
    state: "NEEDS_ATTENTION",
    findings: [
        {
            id: "exposed-port:tcp:111",
            severity: "high",
            title: "Port 111 is open to the internet",
            detail: "rpcbind answers there.",
            remedy: "Run `ufw deny 111` to block it.",
        },
    ],
    summary,
    ...overrides,
});

afterEach(cleanup);

it("says that a Server's install failed instead of what its security is", () => {
    const install = {
        state: "FAILED",
        step: "firewall",
        detail: "nft: no nf_tables.",
        reportedAt: new Date().toISOString(),
    } as const;
    render(<ServerFindings servers={[server({ status: "NOT_INSTALLED", install, summary: null, findings: [] })]} />);
    expect(screen.getByText("Install failed")).toBeTruthy();
    expect(screen.getByText("Turn on the firewall")).toBeTruthy();
    expect(screen.getByText("nft: no nf_tables.")).toBeTruthy();
    expect(screen.queryByText("Nothing to fix")).toBeNull();
});

it("waits for a Fastploy OS update, or for the first report, with what is wrong already", () => {
    render(<ServerSecurityDetails server={server({ status: "UPDATE_AGENT", summary: null })} />);
    expect(screen.getByText("Waiting for Fastploy OS update")).toBeTruthy();
    cleanup();
    render(<ServerSecurityDetails server={server({ status: "WAITING", summary: null })} />);
    expect(screen.getByText("Waiting for the first report")).toBeTruthy();
    expect(screen.getByText("Port 111 is open to the internet")).toBeTruthy();
});

it("lists each finding with its severity, explanation and fix, then the system details", () => {
    render(<ServerSecurityDetails server={server()} />);

    expect(screen.getByText("High")).toBeTruthy();
    expect(screen.getByText("Port 111 is open to the internet")).toBeTruthy();
    expect(screen.getByText("rpcbind answers there.")).toBeTruthy();
    // Commands in a remedy show as code.
    expect(screen.getByText("ufw deny 111").tagName).toBe("CODE");
    expect(screen.getByText("ufw deny 111").parentElement?.textContent).toBe("Run ufw deny 111 to block it.");
    expect(screen.getByText("3 days")).toBeTruthy();
    expect(screen.getByText("2 security, 5 other")).toBeTruthy();
    expect(screen.getByText("Needed")).toBeTruthy();
    expect(screen.getByText("Keys and passwords")).toBeTruthy();
    expect(screen.getByText("Off")).toBeTruthy();
    // Ports say what opened them; the one nothing opened stands out.
    expect(screen.getByText("80, 443").nextElementSibling?.textContent).toBe("Web traffic");
    expect(screen.getByText("5432").nextElementSibling?.textContent).toBe("Public PostgreSQL: db (Production)");
    expect(screen.getByText("111").nextElementSibling?.className).toContain("text-warning");
    expect(screen.getByText("Nothing in Fastploy opened it")).toBeTruthy();
    expect(screen.getByText("111/tcp rpcbind, systemd · 51820/udp")).toBeTruthy();
});

it("says so when there is nothing to fix and describes a quiet, locked-down Server", () => {
    render(
        <ServerSecurityDetails
            server={server({
                findings: [],
                receivedAt: null,
                scannedAt: null,
                summary: {
                    ...summary,
                    uptimeSeconds: 3_600,
                    securityUpdates: 0,
                    otherUpdates: 0,
                    automaticUpdates: false,
                    restartRequired: false,
                    sshPasswordLogin: false,
                    firewall: true,
                    openTcpPorts: [],
                    publicListeners: [],
                },
            })}
        />,
    );

    expect(screen.getByText("Nothing to fix")).toBeTruthy();
    expect(screen.getByText("1 hour")).toBeTruthy();
    expect(screen.getByText("Up to date")).toBeTruthy();
    expect(screen.getByText("Not needed")).toBeTruthy();
    expect(screen.getByText("Keys only")).toBeTruthy();
    expect(screen.getByText("On")).toBeTruthy();
    expect(screen.getByText("Not scanned yet")).toBeTruthy();
    expect(screen.getByText("Nothing")).toBeTruthy();
});

it("counts uptime in the largest whole unit and shows SSH as off when it does not run", () => {
    const facts = (uptimeSeconds: number, sshActive = true) =>
        render(
            <ServerSecurityDetails
                server={server({ summary: { ...summary, uptimeSeconds, sshActive, openTcpPorts: [] } })}
            />,
        );
    facts(86_400);
    expect(screen.getByText("1 day")).toBeTruthy();
    expect(screen.getByText("No TCP port")).toBeTruthy();
    cleanup();
    facts(7_200);
    expect(screen.getByText("2 hours")).toBeTruthy();
    cleanup();
    facts(30, false);
    expect(screen.getByText("1 minute")).toBeTruthy();
    expect(screen.getAllByText("Off").length).toBe(2);
    cleanup();
    facts(600);
    expect(screen.getByText("10 minutes")).toBeTruthy();
});

it("groups findings by Server under its state, score and last report", () => {
    render(
        <ServerFindings
            servers={[
                server(),
                server({ nodeId: "node-2", name: "test-bed-2", status: "WAITING", summary: null, findings: [] }),
                server({ nodeId: "node-3", name: "test-bed-3", receivedAt: null, scannedAt: null }),
            ]}
        />,
    );
    const first = screen.getByRole("region", { name: "test-bed-1" });
    expect(first.textContent).toContain("Needs attention");
    expect(first.textContent).toContain("88 of 100");
    expect(first.textContent).toContain("Reported 5 minutes ago · Scanned 1 hour ago");
    // Each relative time holds the full time on hover, as every list's does.
    expect([...first.querySelectorAll("time")].map((time) => time.getAttribute("title"))).toEqual([
        expect.stringMatching(/^\d+ \w{3} \d{4}, \d{2}:\d{2} UTC$/),
        expect.stringMatching(/^\d+ \w{3} \d{4}, \d{2}:\d{2} UTC$/),
    ]);
    expect(screen.getByRole("region", { name: "test-bed-2" }).textContent).toBe(
        "test-bed-2Waiting for the first report",
    );
    expect(screen.getByRole("region", { name: "test-bed-3" }).textContent).toContain(
        "Reported never · Scanned not yet",
    );
    cleanup();
    const { container } = render(<ServerFindings servers={[]} />);
    expect(container.textContent).toBe("");
});
