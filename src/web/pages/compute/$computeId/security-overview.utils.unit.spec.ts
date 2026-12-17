import type { ServerSecurityView } from "@/shared/model/server-security.model";
import {
    openFromInternet,
    openPorts,
    remedyCommand,
    scanReach,
    securityGaps,
    sshRuleNote,
    sshStat,
    sshSummary,
    summaryLine,
} from "./security-overview.utils";

const server = (name: string, overrides: Partial<ServerSecurityView> = {}): ServerSecurityView => ({
    nodeId: name,
    name,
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

const sshRule = { locked: false, protocols: "TCP", ports: "22", nodeId: null };

describe("openFromInternet", () => {
    it("shows one line when every scanned Server agrees, leaving out Servers without a scan", () => {
        expect(openFromInternet([server("a"), server("b"), server("c", { openTcpPorts: null })])).toEqual([
            { ports: "80, 443, 30432", servers: null },
        ]);
    });

    it("names the Servers of each group when they differ, and says None for a Server with nothing open", () => {
        expect(
            openFromInternet([
                server("a"),
                server("b", { openTcpPorts: [22, 80, 443] }),
                server("c"),
                server("d", { openTcpPorts: [] }),
            ]),
        ).toEqual([
            { ports: "80, 443, 30432", servers: "a, c" },
            { ports: "22, 80, 443", servers: "b" },
            { ports: "None", servers: "d" },
        ]);
    });

    it("has nothing before the first scan", () => {
        expect(openFromInternet([server("a", { openTcpPorts: null })])).toEqual([]);
        expect(openFromInternet([])).toEqual([]);
    });
});

describe("securityGaps", () => {
    it("says why each Server is missing from the summary or may be out of date", () => {
        expect(
            securityGaps([
                server("fine"),
                server("old-os", { status: "UPDATE_AGENT", receivedAt: null, scannedAt: null, publicIpv4: null }),
                server("new", { status: "WAITING", receivedAt: null }),
                server("quiet", {
                    findings: [{ id: "report-outdated", severity: "medium", title: "", detail: "", remedy: "" }],
                }),
                server("unscanned", { scannedAt: null }),
                server("half", { status: "NOT_INSTALLED", scannedAt: null, publicIpv4: null }),
            ]),
        ).toEqual([
            { label: "Install not finished", servers: "half" },
            { label: "Waiting for a Fastploy OS update", servers: "old-os" },
            { label: "Waiting for the first report", servers: "new" },
            { label: "Report out of date", servers: "quiet" },
            { label: "Behind NAT or without a public address, so not scanned from outside", servers: "old-os" },
            { label: "Not scanned from outside yet", servers: "unscanned" },
        ]);
        expect(securityGaps([server("fine")])).toEqual([]);
    });
});

describe("sshSummary", () => {
    it("counts what SSH does across the Servers", () => {
        expect(sshSummary([server("a"), server("b")])).toBe("SSH: off on 2 of 2 Servers");
        expect(sshSummary([server("a", { ssh: "KEYS_ONLY" })])).toBe("SSH: keys only");
        expect(sshSummary([server("a", { ssh: "PASSWORDS_KEPT" })])).toBe(
            "SSH: passwords kept because no account has a key",
        );
        expect(
            sshSummary([
                server("a"),
                server("b", { ssh: "KEYS_ONLY" }),
                server("c", { ssh: "PASSWORDS" }),
                server("d", { ssh: null }),
                server("e"),
            ]),
        ).toBe("SSH: off on 2 of 5 Servers, keys only on 1, accepts passwords on 1, not reported on 1");
    });

    it("says nothing while no Server has a current report", () => {
        expect(sshSummary([server("a", { ssh: null })])).toBeUndefined();
        expect(sshSummary([])).toBeUndefined();
    });
});

describe("sshRuleNote", () => {
    it("says SSH is off behind a rule for port 22, and that nothing answers when the scans agree", () => {
        expect(sshRuleNote(sshRule, [server("a"), server("b")])).toBe(
            "SSH is off on every Server, so nothing answers on port 22.",
        );
        expect(sshRuleNote(sshRule, [server("a"), server("b", { openTcpPorts: [22] })])).toBe(
            "SSH is off on every Server.",
        );
        expect(sshRuleNote(sshRule, [server("a", { openTcpPorts: null })])).toBe("SSH is off on a.");
        expect(sshRuleNote({ ...sshRule, ports: "20-30" }, [server("a"), server("b", { ssh: "KEYS_ONLY" })])).toBe(
            "SSH is off on 1 of 2 Servers.",
        );
    });

    it("looks only at the Server a rule applies to", () => {
        const servers = [server("a"), server("b", { ssh: "KEYS_ONLY" })];
        expect(sshRuleNote({ ...sshRule, nodeId: "a" }, servers)).toBe(
            "SSH is off on a, so nothing answers on port 22.",
        );
        expect(sshRuleNote({ ...sshRule, nodeId: "b" }, servers)).toBeUndefined();
        // A Server that left the Compute.
        expect(sshRuleNote({ ...sshRule, nodeId: "gone" }, servers)).toBeUndefined();
    });

    it("says nothing rather than guess, and nothing for rules that do not open TCP 22", () => {
        expect(sshRuleNote(sshRule, [server("a"), server("b", { ssh: null })])).toBeUndefined();
        expect(sshRuleNote(sshRule, [server("a", { ssh: "PASSWORDS" })])).toBeUndefined();
        expect(sshRuleNote(sshRule, [])).toBeUndefined();
        for (const rule of [
            { ...sshRule, protocols: "UDP" },
            { ...sshRule, ports: "2222" },
            { ...sshRule, ports: "23-30" },
            { ...sshRule, ports: "1-21" },
            { ...sshRule, locked: true },
            { ...sshRule, ports: "80, 443" },
        ]) {
            expect(sshRuleNote(rule, [server("a")]), JSON.stringify(rule)).toBeUndefined();
        }
    });
});

describe("summaryLine", () => {
    const counts = (critical: number, high: number, medium: number, low: number) => ({ critical, high, medium, low });
    const finding = { id: "f", severity: "high" as const, title: "", detail: "", remedy: "" };

    it("names the worst severity, how many more there are and how many Servers they are on", () => {
        const servers = [server("a", { findings: [finding] }), server("b", { findings: [finding] }), server("c")];
        expect(summaryLine({ state: "NEEDS_ATTENTION", counts: counts(0, 1, 2, 2) }, servers)).toBe(
            "1 high finding and 4 more on 2 Servers",
        );
        expect(summaryLine({ state: "AT_RISK", counts: counts(2, 0, 0, 0) }, servers)).toBe(
            "2 critical findings on 2 Servers",
        );
    });

    it("says when there is nothing to fix, nothing reported yet, or no Server", () => {
        expect(summaryLine({ state: "PROTECTED", counts: counts(0, 0, 0, 0) }, [server("a")])).toBe(
            "Nothing to fix on 1 Server",
        );
        expect(summaryLine({ state: null, counts: counts(0, 0, 0, 0) }, [server("a")])).toBe(
            "Waiting for the first reports",
        );
        expect(summaryLine({ state: null, counts: counts(0, 0, 0, 0) }, [])).toBe("No Servers yet");
    });

    it("says nothing to fix only of the Servers that reported, and how open ports were counted", () => {
        const servers = [server("a"), server("b", { status: "WAITING" }), server("c", { status: "WAITING" })];
        expect(summaryLine({ state: "PROTECTED", counts: counts(0, 0, 0, 0) }, servers)).toBe(
            "Nothing to fix on 1 of 3 Servers",
        );
        expect(summaryLine({ state: "PROTECTED", counts: counts(0, 0, 0, 0) }, servers.slice(1))).toBe(
            "Waiting for the first reports",
        );
        expect(scanReach([server("a", { openTcpPorts: [] }), server("b", { openTcpPorts: null })])).toBe(
            "on 1 of 2 Servers",
        );
        expect(scanReach([server("a", { openTcpPorts: [] })])).toBeUndefined();
    });
});

it("joins the ports every scan reached, lowest first, and waits before any scan", () => {
    expect(openPorts([server("a", { openTcpPorts: [443, 80] }), server("b", { openTcpPorts: [22, 80] })])).toEqual([
        22, 80, 443,
    ]);
    expect(openPorts([server("a", { openTcpPorts: null })])).toBeNull();
});

it("says what SSH does on most Servers, and on how many", () => {
    expect(sshStat([server("a", { ssh: "KEYS_ONLY" }), server("b", { ssh: "KEYS_ONLY" })])).toEqual({
        value: "Keys only",
        context: "on 2 Servers",
    });
    expect(
        sshStat([server("a", { ssh: "OFF" }), server("b", { ssh: "PASSWORDS" }), server("c", { ssh: "OFF" })]),
    ).toEqual({ value: "Off", context: "on 2 of 3 Servers" });
    expect(sshStat([server("a", { ssh: null })])).toEqual({
        value: "Not reported",
        context: "Waiting for the reports",
    });
});

it("finds the one command a remedy ends in, and leaves any other remedy a sentence", () => {
    expect(remedyCommand("Run `timedatectl set-ntp true`.")).toEqual({
        lead: "Run this",
        command: "timedatectl set-ntp true",
    });
    expect(remedyCommand("Check them with `systemctl status`.")).toEqual({
        lead: "Check them",
        command: "systemctl status",
    });
    expect(remedyCommand("Lock the account with `passwd -l`, or set a password.")).toBeNull();
    expect(remedyCommand("Set `PermitEmptyPasswords no` in the SSH configuration.")).toBeNull();
    expect(remedyCommand("Free up space or grow the disk.")).toBeNull();
});
