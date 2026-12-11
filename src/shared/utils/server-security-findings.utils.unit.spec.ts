import { cleanSecurityReport } from "@/__tests__/server-security-test.utils";
import type { ServerSecurityReport } from "@/shared/model/server-security-report.model";
import {
    findSecurityIssues,
    reportsFirewall,
    type ServerSecurityFacts,
    securityScore,
    securityState,
} from "./server-security-findings.utils";

const now = new Date("2026-09-25T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

const cleanReport = () => cleanSecurityReport(now);

function facts(change: (report: ServerSecurityReport) => void = () => {}, extra: Partial<ServerSecurityFacts> = {}) {
    const report = cleanReport();
    change(report);
    return {
        report,
        receivedAt: now,
        securityUpdatesSince: null,
        scan: { openTcpPorts: [80, 443], scannedAt: now },
        intendedTcpPorts: [[30432, 30432]] as [number, number][],
        lockdown: "STANDARD" as const,
        firewallWorks: true,
        applyError: null,
        sshPasswordKept: false,
        automaticSecurityUpdates: true,
        restartWindow: "Sundays at 03:00 (UTC)" as string | null,
        privateNetworkUdpPort: 51820 as number | null,
        failedKernels: new Map([["7.0.0-42-generic", "Databases cannot start on it."]]) as ReadonlyMap<string, string>,
        now,
        ...extra,
    };
}

const ids = (input: ServerSecurityFacts) => findSecurityIssues(input).map((finding) => finding.id);
const only = (input: ServerSecurityFacts) => {
    const findings = findSecurityIssues(input);
    expect(findings).toHaveLength(1);
    return findings[0];
};

describe("findSecurityIssues", () => {
    it("finds nothing on a clean Server and nothing before the first report", () => {
        expect(findSecurityIssues(facts())).toEqual([]);
        expect(findSecurityIssues({ ...facts(), report: null })).toEqual([]);
    });

    it("shows a firewall that failed before the first report", () => {
        const failed = { report: null, firewallWorks: false, applyError: "fork/exec /usr/sbin/nft: no such file" };
        expect(findSecurityIssues({ ...facts(), ...failed })).toEqual([
            {
                id: "firewall-not-loaded",
                severity: "critical",
                title: "The firewall isn't protecting this Server",
                detail: "Fastploy's rules are not loaded, so every listening program is reachable. The last try failed: fork/exec /usr/sbin/nft: no such file",
                remedy: "Fastploy tries again by itself. If this stays, run `fastploy-agent repair` on the Server.",
            },
        ]);
    });

    it("rates security updates by how long they waited and lists their packages", () => {
        const pending = (report: ServerSecurityReport) => {
            report.updates.securityCount = 7;
            report.updates.securityPackages = ["libc6", "openssl", "sudo", "curl", "git", "zlib1g", "tar"];
        };
        expect(only(facts(pending))).toMatchObject({
            id: "security-updates",
            severity: "medium",
            title: "7 security updates waiting",
            detail: "libc6, openssl, sudo, curl, git and 2 more have fixes for known vulnerabilities.",
        });
        expect(only(facts(pending, { securityUpdatesSince: daysAgo(9) }))).toMatchObject({
            severity: "high",
            detail: expect.stringContaining("waiting for 9 days"),
        });
        const single = only(
            facts(
                (report) => {
                    report.updates.securityCount = 1;
                    report.updates.securityPackages = ["libc6"];
                },
                { securityUpdatesSince: daysAgo(1) },
            ),
        );
        expect(single.title).toBe("1 security update waiting");
        expect(single.detail).toBe("libc6 has a fix for known vulnerabilities, waiting for 1 day.");
    });

    it("says who installs security updates and when a restart happens", () => {
        const pending = (report: ServerSecurityReport) => {
            report.updates.securityCount = 1;
            report.updates.securityPackages = ["libc6"];
            report.restartRequired = { required: true, since: null, packages: [] };
            report.automaticUpdates.enabled = false;
        };
        const remedies = (extra: Partial<ServerSecurityFacts>) =>
            Object.fromEntries(findSecurityIssues(facts(pending, extra)).map(({ id, remedy }) => [id, remedy]));

        expect(remedies({})).toMatchObject({
            "security-updates": "The Server installs them within a day, or now from the Updates tab.",
            "automatic-updates-off":
                "Fastploy turns them on with the next lockdown. If they stay off, choose Re-apply on the Security tab.",
            "restart-required": "Fastploy restarts it in the next restart window, Sundays at 03:00 (UTC).",
        });
        expect(remedies({ automaticSecurityUpdates: false, restartWindow: null })).toMatchObject({
            "security-updates": "Install them from the Updates tab, or turn on automatic security updates.",
            "automatic-updates-off": "Turn on automatic security updates on the Updates tab.",
            "restart-required": "Restart it from the Updates tab, or turn on automatic restarts.",
        });
    });

    it("lists other updates as low severity", () => {
        expect(only(facts((report) => (report.updates.otherCount = 1)))).toMatchObject({
            id: "other-updates",
            severity: "low",
            title: "1 other update available",
        });
    });

    it("flags automatic updates that are off or not installed", () => {
        const off = only(facts((report) => (report.automaticUpdates.enabled = false)));
        expect(off).toMatchObject({ id: "automatic-updates-off", severity: "high" });
        expect(off.detail).toContain("installed but turned off");
        const missing = only(
            facts((report) => {
                report.automaticUpdates = { installed: false, enabled: false, lastRunAt: null };
            }),
        );
        expect(missing.detail).toContain("is not installed");
    });

    it("flags package lists that are a week old or never refreshed", () => {
        expect(only(facts((report) => (report.updates.listsRefreshedAt = daysAgo(8)))).detail).toContain("8 days ago");
        expect(only(facts((report) => (report.updates.listsRefreshedAt = null))).detail).toContain("never checked");
        expect(ids(facts((report) => (report.updates.listsRefreshedAt = daysAgo(6))))).toEqual([]);
    });

    it("asks for a restart after a kernel or package update, more urgently after two weeks", () => {
        const kernel = only(facts((report) => (report.kernel.newestInstalled = "7.0.0-35-generic")));
        expect(kernel).toMatchObject({ id: "restart-required", severity: "low" });
        expect(kernel.detail).toBe(
            "The Server runs kernel 7.0.0-34-generic; 7.0.0-35-generic is installed and takes effect after a restart.",
        );
        const packages = only(
            facts((report) => {
                report.restartRequired = { required: true, since: daysAgo(15), packages: ["libc6"] };
            }),
        );
        expect(packages).toMatchObject({ severity: "medium", detail: "Updated libc6 take effect after a restart." });
        const unnamed = only(
            facts((report) => (report.restartRequired = { required: true, since: null, packages: [] })),
        );
        expect(unnamed.detail).toBe("Updated packages take effect after a restart.");
        expect(ids(facts((report) => (report.kernel.newestInstalled = "")))).toEqual([]);
        // A kernel that failed Fastploy's check asks for no restart.
        expect(
            ids(
                facts((report) => {
                    report.kernel = {
                        ...report.kernel,
                        newestInstalled: "7.0.0-42-generic",
                        installed: ["7.0.0-42-generic", "7.0.0-34-generic"],
                    };
                    report.restartRequired = {
                        required: true,
                        since: null,
                        packages: ["linux-image-7.0.0-42-generic"],
                    };
                }),
            ),
        ).toEqual([]);
    });

    it("flags a Server running a kernel that failed Fastploy's check, and where a restart moves it", () => {
        const onFailed = facts((report) => {
            report.kernel = {
                running: "7.0.0-42-generic",
                newestInstalled: "7.0.0-42-generic",
                installed: ["7.0.0-42-generic", "7.0.0-38-generic"],
            };
        });
        const [failed, restart] = findSecurityIssues(onFailed).filter(
            ({ id }) => id.startsWith("kernel") || id.startsWith("restart"),
        );
        expect(failed).toMatchObject({
            id: "kernel-failed-check",
            severity: "high",
            detail: "The Server runs kernel 7.0.0-42-generic, which failed Fastploy's check after a restart: Databases cannot start on it.",
            remedy: "A restart moves it to kernel 7.0.0-38-generic; Fastploy restarts it in the next restart window, Sundays at 03:00 (UTC).",
        });
        expect(restart.detail).toBe(
            "The Server runs kernel 7.0.0-42-generic; 7.0.0-38-generic is installed and takes effect after a restart.",
        );
        const stuck = facts((report) => {
            report.kernel = {
                running: "7.0.0-42-generic",
                newestInstalled: "7.0.0-42-generic",
                installed: ["7.0.0-42-generic"],
            };
        });
        expect(findSecurityIssues(stuck).find(({ id }) => id === "kernel-failed-check")?.remedy).toBe(
            "Install another kernel with `apt-get install linux-generic`, then restart it from the Updates tab.",
        );
    });

    it("counts down to the end of security support and flags an ended release", () => {
        const release =
            (id: string, versionId: string, prettyName = "") =>
            (report: ServerSecurityReport) => {
                report.os = { id, versionId, prettyName, codename: "" };
            };
        expect(only(facts(release("ubuntu", "20.04", "Ubuntu 20.04.6 LTS")))).toMatchObject({
            id: "os-unsupported",
            severity: "critical",
            title: "Ubuntu 20.04.6 LTS no longer gets security fixes",
            detail: "Security support ended in May 2025. New vulnerabilities stay open.",
        });
        expect(only(facts(release("debian", "11")))).toMatchObject({
            title: "debian 11 no longer gets security fixes",
        });
        const soon = findSecurityIssues({
            ...facts(release("ubuntu", "22.04")),
            now: new Date("2027-03-01T00:00:00Z"),
        });
        expect(soon[0]).toMatchObject({
            id: "os-support-ending",
            severity: "high",
            title: "ubuntu 22.04 stops getting security fixes in April 2027",
        });
        expect(only(facts(release("ubuntu", "22.04")))).toMatchObject({ severity: "medium" });
        expect(ids(facts(release("ubuntu", "24.04")))).toEqual([]);
        expect(ids(facts(release("alpine", "3.20")))).toEqual([]);
    });

    it("reads SSH settings only while OpenSSH accepts connections", () => {
        const passwords = (report: ServerSecurityReport) => {
            report.ssh.passwordAuthentication = "yes";
            report.ssh.permitRootLogin = "yes";
            report.ssh.permitEmptyPasswords = "yes";
        };
        expect(findSecurityIssues(facts(passwords))).toMatchObject([
            { id: "ssh-empty-passwords", severity: "critical" },
            { id: "ssh-password-login", severity: "high", title: "Root can sign in over SSH with a password" },
        ]);
        const keysForRoot = only(facts((report) => (report.ssh.passwordAuthentication = "yes")));
        expect(keysForRoot.title).toBe("SSH accepts passwords");
        const stopped = facts((report) => {
            passwords(report);
            report.ssh.active = false;
        });
        const absent = facts((report) => {
            passwords(report);
            report.ssh.installed = false;
        });
        expect(ids(stopped)).toEqual([]);
        expect(ids(absent)).toEqual([]);
    });

    it("tells how to turn password sign-in off with and without a lockdown", () => {
        const passwords = (report: ServerSecurityReport) => (report.ssh.passwordAuthentication = "yes");
        const remedy = (extra: Partial<ServerSecurityFacts>) =>
            findSecurityIssues(facts(passwords, extra)).find(({ id }) => id === "ssh-password-login")?.remedy;
        expect(remedy({})).toBe(
            "Someone changed the SSH settings after the lockdown. Choose Re-apply on the Security tab.",
        );
        expect(remedy({ sshPasswordKept: true })).toBe(
            "Add an SSH key for root or an administrator. Passwords stay on until one has a key.",
        );
        expect(remedy({ lockdown: "OFF" })).toBe(
            "Choose Standard lockdown on the Security tab. It allows SSH keys only.",
        );
    });

    it("notes SSH reachable from outside", () => {
        const scan = { openTcpPorts: [22, 443], scannedAt: now };
        expect(only(facts(undefined, { scan }))).toMatchObject({ id: "ssh-public", severity: "low" });
    });

    it("flags root-equivalent accounts and accounts without a password", () => {
        const findings = findSecurityIssues(
            facts((report) => {
                report.accounts.extraRootAccounts = ["toor"];
                report.accounts.emptyPasswordAccounts = ["guest", "backup"];
            }),
        );
        expect(findings.map(({ id, severity, title }) => ({ id, severity, title }))).toEqual([
            { id: "extra-root-accounts", severity: "critical", title: "toor has root's full control" },
            { id: "empty-passwords", severity: "critical", title: "guest, backup have no password" },
        ]);
        const plural = findSecurityIssues(
            facts((report) => {
                report.accounts.extraRootAccounts = ["a", "b"];
                report.accounts.emptyPasswordAccounts = ["guest"];
            }),
        );
        expect(plural.map((finding) => finding.title)).toEqual([
            "a, b have root's full control",
            "guest has no password",
        ]);
    });

    it("flags password hashes anyone can read and system files anyone can change", () => {
        const findings = findSecurityIssues(
            facts((report) => {
                report.fileModes = { "/etc/shadow": "0644", "/etc/passwd": "0666", "/etc/group": "0644" };
            }),
        );
        expect(findings.map(({ id, title }) => ({ id, title }))).toEqual([
            { id: "shadow-readable", title: "Every user can read the password hashes" },
            { id: "writable-system-files", title: "/etc/passwd can be changed by any user" },
        ]);
        const both = findSecurityIssues(
            facts((report) => (report.fileModes = { "/etc/passwd": "0666", "/etc/group": "0666" })),
        );
        expect(both[0].title).toBe("/etc/passwd, /etc/group can be changed by any user");
    });

    it("flags TCP ports the outside scan reached, naming the program that answers, except intended ones", () => {
        const findings = findSecurityIssues(
            facts(
                (report) => {
                    report.listening.push(
                        { protocol: "tcp", address: "0.0.0.0", port: 111, processes: ["rpcbind"], scope: "public" },
                        {
                            protocol: "tcp",
                            address: "::",
                            port: 111,
                            processes: ["rpcbind", "systemd"],
                            scope: "public",
                        },
                        { protocol: "tcp", address: "0.0.0.0", port: 8080, processes: ["node"], scope: "public" },
                    );
                },
                {
                    scan: { openTcpPorts: [80, 111, 443, 5432, 8080, 9001, 30432], scannedAt: now },
                    intendedTcpPorts: [
                        [30432, 30432],
                        [9000, 9010],
                    ],
                },
            ),
        );
        expect(findings.map(({ id, severity, detail }) => ({ id, severity, detail }))).toEqual([
            {
                id: "exposed-port:tcp:111",
                severity: "high",
                detail: "Fastploy reached it from outside; rpcbind, systemd answer there. Programs listening on every address are reachable unless a firewall blocks them.",
            },
            {
                id: "exposed-port:tcp:5432",
                severity: "high",
                detail: "Fastploy reached it from outside. Programs listening on every address are reachable unless a firewall blocks them.",
            },
            {
                id: "exposed-port:tcp:8080",
                severity: "high",
                detail: "Fastploy reached it from outside; node answers there. Programs listening on every address are reachable unless a firewall blocks them.",
            },
        ]);
        expect(findings[0].remedy).toBe("Make the program listen on a private address.");
        const withoutLockdown = findSecurityIssues(
            facts(undefined, { lockdown: "OFF", scan: { openTcpPorts: [5432], scannedAt: now } }),
        );
        expect(withoutLockdown.find(({ id }) => id === "exposed-port:tcp:5432")?.remedy).toBe(
            "Choose Standard lockdown on the Security tab. Its firewall closes ports you did not open.",
        );
    });

    it("does not count a port Fastploy opened on purpose when it scanned, such as a since deleted database's", () => {
        const findings = findSecurityIssues(
            facts(undefined, {
                scan: {
                    openTcpPorts: [80, 443, 6379, 27017, 30306],
                    intendedOpenTcpPorts: [27017, 30306],
                    scannedAt: now,
                },
                intendedTcpPorts: [],
            }),
        );
        expect(findings.map(({ id }) => id).filter((id) => id.startsWith("exposed-port"))).toEqual([
            "exposed-port:tcp:6379",
        ]);
    });

    it("flags a port Fastploy opens that something in front of the Server blocks, while Fastploy still opens it", () => {
        const scan = { openTcpPorts: [80], blockedTcpPorts: [443, 30432], scannedAt: now };
        const intended: [number, number][] = [
            [443, 443],
            [30432, 30432],
        ];
        const findings = findSecurityIssues(facts(() => {}, { scan, intendedTcpPorts: intended }));
        expect(findings.map(({ id }) => id)).toEqual(["blocked-port:tcp:443", "blocked-port:tcp:30432"]);
        expect(findings[0]).toEqual({
            id: "blocked-port:tcp:443",
            severity: "medium",
            title: "Port 443 is blocked before it reaches the Server",
            detail: "Fastploy opens it to anyone, but the outside scan got no answer. Probably your hosting provider's firewall drops it.",
            remedy: "Allow TCP 443 from anywhere in your hosting provider's firewall.",
        });

        // ufw on the Server drops traffic too.
        const withUfw = findSecurityIssues(
            facts((report) => (report.firewall.ufwActive = true), { scan, intendedTcpPorts: intended }),
        );
        expect(withUfw[0].detail).toContain("Probably ufw on the Server, or your hosting provider's firewall");

        // The App public port went away since the scan: its port is no longer Fastploy's to open.
        expect(ids(facts(() => {}, { scan, intendedTcpPorts: [[443, 443]] }))).toEqual(["blocked-port:tcp:443"]);
        // Scans from before blocked ports were recorded have none.
        expect(ids(facts(() => {}, { scan: { openTcpPorts: [], scannedAt: now } }))).toEqual([]);
    });

    it("counts public UDP listeners as open only while no firewall runs", () => {
        const udp = (report: ServerSecurityReport) => {
            report.firewall.nftablesTables = ["inet fastploy"];
            report.listening.push(
                { protocol: "udp", address: "0.0.0.0", port: 111, processes: ["rpcbind"], scope: "public" },
                { protocol: "udp", address: "::", port: 111, processes: ["rpcbind"], scope: "public" },
                { protocol: "udp", address: "0.0.0.0", port: 5353, processes: [], scope: "public" },
                { protocol: "udp", address: "0.0.0.0", port: 41641, processes: ["tailscaled"], scope: "public" },
                { protocol: "udp", address: "10.0.0.2", port: 9999, processes: [], scope: "private" },
            );
        };
        expect(findSecurityIssues(facts(udp)).map(({ id, detail }) => ({ id, detail }))).toEqual([
            { id: "exposed-port:udp:111", detail: expect.stringMatching(/^rpcbind accepts UDP traffic/) },
            { id: "exposed-port:udp:5353", detail: expect.stringMatching(/^A program accepts UDP traffic/) },
        ]);
        expect(
            ids(
                facts((report) => {
                    udp(report);
                    report.firewall.ufwActive = true;
                }),
            ),
        ).toEqual([]);
    });

    it("reads the lockdown in a generation 2 Server's one table from the Agent's word", () => {
        const generationTwo = (filtering: boolean) => (report: ServerSecurityReport) => {
            report.firewall = { nftablesTables: ["inet fastploy"], ufwActive: false, filtering };
            report.listening.push({ protocol: "udp", address: "0.0.0.0", port: 5353, processes: [], scope: "public" });
        };
        const meshPort = { privateNetworkUdpPort: 51820 };
        expect(ids(facts(generationTwo(true), meshPort))).toEqual([]);
        // wg0's port is expected open; another listener is open while the lockdown's chain is missing.
        expect(ids(facts(generationTwo(false), meshPort))).toEqual(["exposed-port:udp:5353"]);
    });

    it("finds the firewall in a report by its table, and by the lockdown's chain while a lockdown is on", () => {
        const reported = (nftablesTables: string[], filtering?: boolean) => ({
            firewall: { nftablesTables, ufwActive: false, filtering },
        });
        expect(reportsFirewall(reported(["inet fastploy"], true), "STANDARD")).toBe(true);
        expect(reportsFirewall(reported(["inet fastploy"], false), "STANDARD")).toBe(false);
        expect(reportsFirewall(reported(["inet fastploy"], false), "OFF")).toBe(true);
        expect(reportsFirewall(reported([], false), "OFF")).toBe(false);
        // Generation 1's own table, from an Agent that says the chain is not there, is not taken for it.
        expect(reportsFirewall(reported(["inet fastploy", "inet fastploy_access"], false), "STRICT")).toBe(false);
        expect(reportsFirewall(reported(["inet fastploy", "inet fastploy_access"]), "STRICT")).toBe(true);
    });

    it("expects only the Compute's own private network port to listen on every address", () => {
        // wg0 listens on UDP 51820 on every address; the lockdown's chain is missing, so listeners count as open.
        const unfiltered = (report: ServerSecurityReport) => {
            report.firewall = { nftablesTables: ["inet fastploy"], ufwActive: false, filtering: false };
        };
        // Generation 2's mesh is that port.
        expect(ids(facts(unfiltered, { privateNetworkUdpPort: 51820 }))).toEqual([]);
        // A generation 1 Compute brings its own network, so the same listener is someone else's WireGuard.
        expect(ids(facts(unfiltered, { privateNetworkUdpPort: null }))).toEqual(["exposed-port:udp:51820"]);
    });

    it("reports a firewall that does not work, whether or not the lockdown is on", () => {
        expect(only(facts(undefined, { firewallWorks: false }))).toMatchObject({
            id: "firewall-not-loaded",
            severity: "critical",
            detail: "Fastploy's rules are not loaded, so every listening program is reachable.",
        });
        expect(ids(facts(undefined, { firewallWorks: false, lockdown: "OFF" }))).toEqual([
            "firewall-not-loaded",
            "lockdown-off",
        ]);
    });

    it("reports a lockdown that failed while the firewall works, or that is off", () => {
        const noTable = (report: ServerSecurityReport) => (report.firewall.nftablesTables = ["inet fastploy"]);
        expect(
            findSecurityIssues(facts(undefined, { applyError: "SSH: OpenSSH refused the lockdown settings" })),
        ).toEqual([
            {
                id: "lockdown-failed",
                severity: "high",
                title: "The lockdown could not be applied",
                detail: "SSH: OpenSSH refused the lockdown settings",
                remedy: "Fix the cause on the Server. Fastploy tries again within an hour, or at once when you choose Re-apply on the Security tab.",
            },
        ]);
        expect(findSecurityIssues(facts(noTable, { lockdown: "OFF" }))).toMatchObject([
            { id: "lockdown-off", severity: "medium", remedy: "Choose Standard lockdown on the Security tab." },
        ]);
        expect(ids(facts(undefined, { lockdown: "STRICT" }))).toEqual([]);
    });

    it("flags an unsynchronized clock, a full disk and failed services", () => {
        const findings = findSecurityIssues(
            facts((report) => {
                report.timeSynchronized = false;
                report.rootDiskUsedPercent = 93;
                report.failedUnits = ["session-c165.scope", "rpc-statd.service", "run-u42.scope"];
            }),
        );
        expect(findings.map(({ id, title }) => ({ id, title }))).toEqual([
            { id: "clock-not-synchronized", title: "The clock is not synchronized" },
            { id: "disk-full", title: "The system disk is 93% full" },
            { id: "failed-services", title: "1 system service failed" },
        ]);
        expect(findings.at(-1)?.detail).toBe("rpc-statd.service did not start or stopped with an error.");
        expect(
            ids(
                facts((report) => {
                    report.timeSynchronized = null;
                    report.rootDiskUsedPercent = null;
                    // Failed SSH login sessions are no services.
                    report.failedUnits = ["session-c165.scope", "session-c254.scope"];
                }),
            ),
        ).toEqual([]);
    });

    it("names kernel settings weaker than the hardened values and ignores unread ones", () => {
        const weaker = only(
            facts((report) => {
                report.sysctl["net.ipv4.conf.default.accept_redirects"] = "1";
                report.sysctl["kernel.kptr_restrict"] = "2";
                delete report.sysctl["fs.suid_dumpable"];
            }),
        );
        expect(weaker).toMatchObject({
            id: "kernel-settings",
            title: "1 kernel network setting weaker than recommended",
            detail: "net.ipv4.conf.default.accept_redirects differs from the hardened value.",
        });
        const several = only(
            facts((report) => {
                report.sysctl["net.ipv4.conf.all.send_redirects"] = "1";
                report.sysctl["net.ipv4.conf.default.send_redirects"] = "1";
            }),
        );
        expect(several.detail).toBe(
            "net.ipv4.conf.all.send_redirects, net.ipv4.conf.default.send_redirects differ from the hardened value.",
        );
        expect(several.remedy).toBe("Someone changed them after the lockdown. Choose Re-apply on the Security tab.");
        const off = findSecurityIssues(
            facts((report) => (report.sysctl["fs.suid_dumpable"] = "2"), { lockdown: "OFF" }),
        ).find(({ id }) => id === "kernel-settings");
        expect(off?.remedy).toBe("Choose Standard lockdown on the Security tab.");
    });

    it("flags an old report and unreadable report parts", () => {
        const findings = findSecurityIssues(
            facts((report) => (report.errors = ["ssh: sshd -T failed"]), { receivedAt: daysAgo(2) }),
        );
        expect(findings.map(({ id, detail }) => ({ id, detail }))).toEqual([
            { id: "report-outdated", detail: "The Server last reported 2 days ago." },
            { id: "report-incomplete", detail: "ssh: sshd -T failed" },
        ]);
        expect(ids({ ...facts(), receivedAt: null, scan: null })).toEqual([]);
    });

    it("orders findings from critical to low", () => {
        const severities = findSecurityIssues(
            facts((report) => {
                report.failedUnits = ["a.service"];
                report.accounts.emptyPasswordAccounts = ["guest"];
                report.timeSynchronized = false;
                report.automaticUpdates.enabled = false;
            }),
        ).map((finding) => finding.severity);
        expect(severities).toEqual(["critical", "high", "medium", "low"]);
    });
});

describe("securityScore and securityState", () => {
    const finding = (severity: "critical" | "high" | "medium" | "low") => ({
        id: severity,
        severity,
        title: "",
        detail: "",
        remedy: "",
    });

    it("takes points by severity and never goes below zero", () => {
        expect(securityScore([])).toBe(100);
        expect(securityScore([finding("high"), finding("medium"), finding("low")])).toBe(82);
        expect(securityScore([finding("critical"), finding("critical"), finding("critical")])).toBe(10);
        expect(securityScore(Array.from({ length: 4 }, () => finding("critical")))).toBe(0);
    });

    it("is at risk with a critical finding, needs attention with high or medium, protected otherwise", () => {
        expect(securityState([finding("low"), finding("critical")])).toBe("AT_RISK");
        expect(securityState([finding("high")])).toBe("NEEDS_ATTENTION");
        expect(securityState([finding("medium")])).toBe("NEEDS_ATTENTION");
        expect(securityState([finding("low")])).toBe("PROTECTED");
        expect(securityState([])).toBe("PROTECTED");
    });
});
