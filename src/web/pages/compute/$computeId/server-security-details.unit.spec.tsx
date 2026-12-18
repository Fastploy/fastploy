import { cleanup, render, screen } from "@testing-library/react";
import { spokenText } from "@/__tests__/spoken-text.utils";
import type { ServerSecuritySummary, ServerSecurityView } from "@/shared/model/server-security.model";
import { SecurityFindings } from "./server-security-details";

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
    render(<SecurityFindings servers={[server({ status: "NOT_INSTALLED", install, summary: null, findings: [] })]} />);
    expect(screen.getByText("Install failed")).toBeTruthy();
    expect(screen.getByText("Turn on the firewall")).toBeTruthy();
    expect(screen.getByText("nft: no nf_tables.")).toBeTruthy();
    expect(screen.queryByText("Nothing to fix")).toBeNull();
});

it("waits for a Fastploy OS update, or for the first report, with what is wrong already", () => {
    render(<SecurityFindings servers={[server({ status: "UPDATE_AGENT", summary: null, findings: [] })]} />);
    expect(screen.getByText("Waiting for Fastploy OS update")).toBeTruthy();
    cleanup();
    render(<SecurityFindings servers={[server({ status: "WAITING", summary: null })]} />);
    expect(screen.getByText("Waiting for the first report")).toBeTruthy();
    expect(screen.getByText("Port 111 is open to the internet")).toBeTruthy();
    expect(screen.queryByText("System details")).toBeNull();
});

it("lists each finding with its severity, explanation, fix and Server, then the system details", () => {
    render(<SecurityFindings servers={[server()]} />);

    expect(screen.getByText("High")).toBeTruthy();
    expect(screen.getByText("Port 111 is open to the internet")).toBeTruthy();
    expect(screen.getByText("rpcbind answers there.")).toBeTruthy();
    // A command inside a sentence shows as code.
    expect(screen.getByText("ufw deny 111").tagName).toBe("CODE");
    expect(screen.getByText("ufw deny 111").parentElement?.textContent).toBe("Run ufw deny 111 to block it.");
    expect(screen.getAllByText("test-bed-1").length).toBeGreaterThan(0);
    expect(screen.getByText("System details")).toBeTruthy();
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

it("offers a remedy that ends in one command as a command to copy on its Server", () => {
    const finding = (remedy: string) => ({ id: remedy, severity: "low" as const, title: remedy, detail: "", remedy });
    render(
        <SecurityFindings
            servers={[
                server({
                    findings: [
                        finding("Run `timedatectl set-ntp true`."),
                        finding("Check them with `systemctl status`."),
                    ],
                }),
            ]}
        />,
    );
    expect(screen.getByText("Run this on", { exact: false }).textContent).toBe("Run this on test-bed-1:");
    expect(screen.getByText("Check them on", { exact: false }).textContent).toBe("Check them on test-bed-1:");
    expect(screen.getAllByRole("button", { name: "Copy command" })).toHaveLength(2);
    expect(screen.getByText("timedatectl set-ntp true").tagName).toBe("SPAN");
});

it("puts the worst findings first across the Servers, and folds the rest", () => {
    const finding = (id: string, severity: "critical" | "high" | "medium" | "low") => ({
        id,
        severity,
        title: id,
        detail: "",
        remedy: "",
    });
    render(
        <SecurityFindings
            servers={[
                server({ findings: [finding("low one", "low"), finding("medium one", "medium")] }),
                server({
                    nodeId: "node-2",
                    name: "test-bed-2",
                    findings: [
                        finding("critical one", "critical"),
                        finding("high one", "high"),
                        finding("low two", "low"),
                        finding("low three", "low"),
                    ],
                }),
            ]}
        />,
    );
    expect([...document.querySelectorAll(".cp-f-t")].map((title) => title.textContent)).toEqual([
        "critical one",
        "high one",
        "medium one",
        "low one",
    ]);
    expect(screen.getByRole("button", { name: "Show all 6 findings" })).toBeTruthy();
    // Each finding's Server keeps its ending where its column cuts the name: test-bed-2's two, then test-bed-1's.
    expect([...document.querySelectorAll(".cp-f-srv")].map((name) => spokenText(name))).toEqual([
        "test-bed-2",
        "test-bed-2",
        "test-bed-1",
        "test-bed-1",
    ]);
    expect([...document.querySelectorAll(".cp-f-srv .tail")].map((tail) => tail.textContent)).toEqual([
        "-2",
        "-2",
        "-1",
        "-1",
    ]);
});

it("says so when there is nothing to fix and describes a quiet, locked-down Server", () => {
    render(
        <SecurityFindings
            servers={[
                server({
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
                }),
            ]}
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
            <SecurityFindings
                servers={[server({ summary: { ...summary, uptimeSeconds, sshActive, openTcpPorts: [] } })]}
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

it("heads each Server's system details with its state, score and last report", () => {
    render(
        <SecurityFindings
            servers={[
                server(),
                server({ nodeId: "node-2", name: "test-bed-2", status: "WAITING", summary: null, findings: [] }),
                server({ nodeId: "node-3", name: "test-bed-3", receivedAt: null, scannedAt: null }),
            ]}
        />,
    );
    const first = screen.getByRole("region", { name: "test-bed-1" });
    expect(first.textContent).toContain("Needs attention, 88 of 100");
    expect(first.textContent).toContain("Reported 5 minutes ago · Scanned 1 hour ago");
    // Each relative time holds the full time on hover, as every list's does.
    expect([...first.querySelectorAll("time")].map((time) => time.getAttribute("title"))).toEqual([
        expect.stringMatching(/^\d+ \w{3} \d{4}, \d{2}:\d{2} UTC$/),
        expect.stringMatching(/^\d+ \w{3} \d{4}, \d{2}:\d{2} UTC$/),
    ]);
    expect(screen.queryByRole("region", { name: "test-bed-2" })).toBeNull();
    expect(screen.getByRole("region", { name: "test-bed-3" }).textContent).toContain(
        "Reported never · Scanned not yet",
    );
    cleanup();
    const { container } = render(<SecurityFindings servers={[]} />);
    expect(container.textContent).toBe("");
});
