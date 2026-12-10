import { formatMonthYear } from "@/shared/format/date";
import type { Lockdown } from "@/shared/model/compute-lockdown.model";
import type { ServerSecurityReport } from "@/shared/model/server-security-report.model";
import { bootTarget, needsRestart } from "./kernel-choice.utils";

export type SecuritySeverity = "critical" | "high" | "medium" | "low";

export type SecurityFinding = {
    /** Stable across reports, so an Alert and the UI can tell one finding from another. */
    id: string;
    severity: SecuritySeverity;
    title: string;
    detail: string;
    remedy: string;
};

export type ServerSecurityFacts = {
    report: ServerSecurityReport | null;
    receivedAt: Date | null;
    securityUpdatesSince: Date | null;
    /**
     * The last outside scan; `intendedOpenTcpPorts` are the open ports Fastploy meant to open at that time, and
     * `blockedTcpPorts` the ports it opened to anyone that got no answer.
     */
    scan: {
        openTcpPorts: number[];
        intendedOpenTcpPorts?: number[];
        blockedTcpPorts?: number[];
        scannedAt: Date;
    } | null;
    /** TCP port ranges open to anyone on purpose: App public ports, and firewall rules under a lockdown. */
    intendedTcpPorts: [number, number][];
    lockdown: Lockdown;
    /** Whether the firewall protects the Server, null while nothing says. */
    firewallWorks: boolean | null;
    /** What failed when the Server last applied the lockdown, if anything. */
    applyError: string | null;
    /** The lockdown kept SSH passwords on because no account has a key. */
    sshPasswordKept: boolean;
    /** The Compute's System updates setting for daily security updates. */
    automaticSecurityUpdates: boolean;
    /** When automatic restarts happen, such as "Sundays at 03:00 (UTC)", or null while they are off. */
    restartWindow: string | null;
    /** Kernels that failed Fastploy's check after a restart on some Server, with why; no restart boots them. */
    failedKernels: ReadonlyMap<string, string>;
    /**
     * The Compute's private network's UDP port, which listens on every address on purpose: `wg0`'s 51820 on generation
     * 2, null on a generation 1 Compute, which brings its own network.
     */
    privateNetworkUdpPort: number | null;
    now: Date;
};

export type SecurityState = "PROTECTED" | "NEEDS_ATTENTION" | "AT_RISK";

const DAY_MS = 86_400_000;
const severityOrder: SecuritySeverity[] = ["critical", "high", "medium", "low"];
/** One critical finding costs as much as a handful of lesser ones; a typical unhardened VPS lands near 50. */
const severityWeight: Record<SecuritySeverity, number> = { critical: 30, high: 12, medium: 5, low: 1 };

/** Web traffic is open on purpose on every Server. */
export const EXPECTED_PUBLIC_TCP_PORTS = [80, 443];
/** DHCP replies, the private network's VXLAN 8472 (which Fastploy's firewall blocks) and Tailscale. */
const EXPECTED_PUBLIC_UDP_PORTS = new Set([68, 546, 8472, 41641]);
const SSH_PORT = 22;

/** Kernel settings the Standard lockdown applies, with the value it sets. */
export const HARDENED_SYSCTLS: Record<string, readonly string[]> = {
    "net.ipv4.conf.all.accept_redirects": ["0"],
    "net.ipv4.conf.default.accept_redirects": ["0"],
    "net.ipv6.conf.all.accept_redirects": ["0"],
    "net.ipv6.conf.default.accept_redirects": ["0"],
    "net.ipv4.conf.all.send_redirects": ["0"],
    "net.ipv4.conf.default.send_redirects": ["0"],
    "net.ipv4.conf.all.accept_source_route": ["0"],
    "net.ipv6.conf.all.accept_source_route": ["0"],
    "net.ipv4.tcp_syncookies": ["1"],
    "net.ipv4.icmp_echo_ignore_broadcasts": ["1"],
    "net.ipv4.icmp_ignore_bogus_error_responses": ["1"],
    "kernel.randomize_va_space": ["2"],
    "kernel.kptr_restrict": ["1", "2"],
    "kernel.dmesg_restrict": ["1"],
    "fs.suid_dumpable": ["0"],
};

/**
 * When each supported release stops getting security fixes, from the vendors' published schedules: the end
 * of Ubuntu's standard support, and the end of Debian LTS.
 */
const OS_SECURITY_SUPPORT_ENDS: Record<string, string> = {
    "ubuntu 20.04": "2025-05-31",
    "ubuntu 22.04": "2027-04-30",
    "ubuntu 24.04": "2029-04-30",
    "ubuntu 26.04": "2031-04-30",
    "debian 11": "2026-08-31",
    "debian 12": "2028-06-30",
    "debian 13": "2030-06-30",
};

function days(from: Date, to: Date) {
    return Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY_MS));
}

function count(value: number, noun: string) {
    return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function list(values: readonly string[], limit = 5) {
    const shown = values.slice(0, limit).join(", ");
    return values.length > limit ? `${shown} and ${values.length - limit} more` : shown;
}

type Rule = (report: ServerSecurityReport, facts: ServerSecurityFacts) => SecurityFinding[];

function securityUpdateFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const { securityCount, securityPackages, otherCount } = report.updates;
    const findings: SecurityFinding[] = [];
    if (securityCount > 0) {
        const waited = facts.securityUpdatesSince ? days(facts.securityUpdatesSince, facts.now) : 0;
        findings.push({
            id: "security-updates",
            severity: waited >= 7 ? "high" : "medium",
            title: `${count(securityCount, "security update")} waiting`,
            detail: `${list(securityPackages)} ${securityCount === 1 ? "has a fix" : "have fixes"} for known vulnerabilities${waited > 0 ? `, waiting for ${count(waited, "day")}` : ""}.`,
            remedy: facts.automaticSecurityUpdates
                ? "The Server installs them within a day, or now from the Updates tab."
                : "Install them from the Updates tab, or turn on automatic security updates.",
        });
    }
    if (otherCount > 0) {
        findings.push({
            id: "other-updates",
            severity: "low",
            title: `${count(otherCount, "other update")} available`,
            detail: "Bug fixes and improvements that are not security fixes.",
            remedy: "Install them from the Updates tab, or turn on monthly updates.",
        });
    }
    return findings;
}

function automaticUpdateFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const findings: SecurityFinding[] = [];
    if (!report.automaticUpdates.enabled) {
        findings.push({
            id: "automatic-updates-off",
            severity: "high",
            title: "Security updates do not install automatically",
            detail: report.automaticUpdates.installed
                ? "unattended-upgrades is installed but turned off, so fixes wait until someone installs them."
                : "unattended-upgrades is not installed, so fixes wait until someone installs them.",
            remedy: facts.automaticSecurityUpdates
                ? "Fastploy turns them on with the next lockdown. If they stay off, choose Re-apply on the Security tab."
                : "Turn on automatic security updates on the Updates tab.",
        });
    }
    const refreshed = report.updates.listsRefreshedAt;
    if (!refreshed || days(refreshed, facts.now) >= 7) {
        findings.push({
            id: "package-lists-stale",
            severity: "medium",
            title: "Package lists are out of date",
            detail: refreshed
                ? `The Server last checked for updates ${count(days(refreshed, facts.now), "day")} ago, so the update counts may be missing fixes.`
                : "The Server has never checked for updates, so the update counts may be missing fixes.",
            remedy: "Run `apt-get update`, and keep the daily refresh on.",
        });
    }
    return findings;
}

function restartFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const failed = new Set(facts.failedKernels.keys());
    const findings = failedKernelFindings(report, facts);
    if (!needsRestart(report, failed)) return findings;
    const { since, packages } = report.restartRequired;
    const target = bootTarget(report.kernel, failed);
    const waited = since ? days(since, facts.now) : 0;
    return [
        ...findings,
        {
            id: "restart-required",
            severity: waited >= 14 ? "medium" : "low",
            title: "Restart needed to finish updates",
            detail:
                target && target !== report.kernel.running
                    ? `The Server runs kernel ${report.kernel.running}; ${target} is installed and takes effect after a restart.`
                    : `Updated ${list(packages) || "packages"} take effect after a restart.`,
            remedy: facts.restartWindow
                ? `Fastploy restarts it in the next restart window, ${facts.restartWindow}.`
                : "Restart it from the Updates tab, or turn on automatic restarts.",
        },
    ];
}

/** A Server running a kernel that failed Fastploy's check, which a restart moves to another kernel. */
function failedKernelFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const reason = facts.failedKernels.get(report.kernel.running);
    if (!reason) return [];
    const target = bootTarget(report.kernel, new Set(facts.failedKernels.keys()));
    return [
        {
            id: "kernel-failed-check",
            severity: "high",
            title: "Kernel failed Fastploy's check",
            detail: `The Server runs kernel ${report.kernel.running}, which failed Fastploy's check after a restart: ${reason}`,
            remedy: target
                ? `A restart moves it to kernel ${target}${facts.restartWindow ? `; Fastploy restarts it in the next restart window, ${facts.restartWindow}` : ". Restart it from the Updates tab"}.`
                : "Install another kernel with `apt-get install linux-generic`, then restart it from the Updates tab.",
        },
    ];
}

function osSupportFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const end = OS_SECURITY_SUPPORT_ENDS[`${report.os.id} ${report.os.versionId}`];
    if (!end) return [];
    const endDate = new Date(`${end}T23:59:59Z`);
    const remaining = Math.ceil((endDate.getTime() - facts.now.getTime()) / DAY_MS);
    const name = report.os.prettyName || `${report.os.id} ${report.os.versionId}`;
    const replace = "Add a Server with a supported release to this Compute, then remove this one.";
    if (remaining <= 0) {
        return [
            {
                id: "os-unsupported",
                severity: "critical",
                title: `${name} no longer gets security fixes`,
                detail: `Security support ended in ${formatMonthYear(endDate)}. New vulnerabilities stay open.`,
                remedy: replace,
            },
        ];
    }
    if (remaining > 365) return [];
    return [
        {
            id: "os-support-ending",
            severity: remaining <= 90 ? "high" : "medium",
            title: `${name} stops getting security fixes in ${formatMonthYear(endDate)}`,
            detail: `${count(remaining, "day")} of security support are left.`,
            remedy: replace,
        },
    ];
}

function sshFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const { ssh } = report;
    if (!ssh.installed || !ssh.active) return [];
    const findings: SecurityFinding[] = [];
    if (ssh.permitEmptyPasswords === "yes") {
        findings.push({
            id: "ssh-empty-passwords",
            severity: "critical",
            title: "SSH accepts accounts with an empty password",
            detail: "Anyone who knows the name of such an account can sign in.",
            remedy: "Set `PermitEmptyPasswords no` in the SSH configuration.",
        });
    }
    if (ssh.passwordAuthentication === "yes") {
        const root = ssh.permitRootLogin === "yes";
        findings.push({
            id: "ssh-password-login",
            severity: "high",
            title: root ? "Root can sign in over SSH with a password" : "SSH accepts passwords",
            detail: "Bots try common passwords against every public Server around the clock. SSH keys cannot be guessed.",
            remedy: sshPasswordRemedy(facts),
        });
    }
    if (facts.scan?.openTcpPorts.includes(SSH_PORT)) {
        findings.push({
            id: "ssh-public",
            severity: "low",
            title: "SSH is open to the internet",
            detail: "Anyone can reach the sign-in prompt, even when it only accepts keys.",
            remedy: "Limit the SSH firewall rule to your own addresses, or choose Strict lockdown on the Security tab.",
        });
    }
    return findings;
}

function sshPasswordRemedy(facts: ServerSecurityFacts) {
    if (facts.lockdown === "OFF") return "Choose Standard lockdown on the Security tab. It allows SSH keys only.";
    if (facts.sshPasswordKept) {
        return "Add an SSH key for root or an administrator. Passwords stay on until one has a key.";
    }
    return "Someone changed the SSH settings after the lockdown. Choose Re-apply on the Security tab.";
}

function accountFindings(report: ServerSecurityReport): SecurityFinding[] {
    const { extraRootAccounts, emptyPasswordAccounts } = report.accounts;
    const findings: SecurityFinding[] = [];
    if (extraRootAccounts.length > 0) {
        findings.push({
            id: "extra-root-accounts",
            severity: "critical",
            title: `${list(extraRootAccounts)} ${extraRootAccounts.length === 1 ? "has" : "have"} root's full control`,
            detail: "An account other than root has user ID 0. This is a common sign of a break-in.",
            remedy: "Find out who created it. Remove it, or give it its own user ID.",
        });
    }
    if (emptyPasswordAccounts.length > 0) {
        findings.push({
            id: "empty-passwords",
            severity: "critical",
            title: `${list(emptyPasswordAccounts)} ${emptyPasswordAccounts.length === 1 ? "has" : "have"} no password`,
            detail: "An account with an empty password may sign in without any secret.",
            remedy: "Lock the account with `passwd -l`, or set a password.",
        });
    }
    return findings;
}

function fileModeFindings(report: ServerSecurityReport): SecurityFinding[] {
    const findings: SecurityFinding[] = [];
    const shadow = report.fileModes["/etc/shadow"];
    if (shadow && (Number.parseInt(shadow, 8) & 0o004) !== 0) {
        findings.push({
            id: "shadow-readable",
            severity: "critical",
            title: "Every user can read the password hashes",
            detail: "/etc/shadow is readable by all accounts, so anyone on the Server can try to crack them.",
            remedy: "Run `chmod 640 /etc/shadow`.",
        });
    }
    const writable = Object.entries(report.fileModes)
        .filter(([, mode]) => (Number.parseInt(mode, 8) & 0o002) !== 0)
        .map(([file]) => file);
    if (writable.length > 0) {
        findings.push({
            id: "writable-system-files",
            severity: "high",
            title: `${list(writable)} can be changed by any user`,
            detail: "Anyone on the Server could add accounts or change how SSH lets people in.",
            remedy: "Remove write access for other users with `chmod o-w`.",
        });
    }
    return findings;
}

function exposedPortFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const intendedWhenScanned = new Set(facts.scan?.intendedOpenTcpPorts);
    const tcp = (facts.scan?.openTcpPorts ?? [])
        .filter(
            (port) =>
                port !== SSH_PORT &&
                !EXPECTED_PUBLIC_TCP_PORTS.includes(port) &&
                !intendedWhenScanned.has(port) &&
                !facts.intendedTcpPorts.some(([start, end]) => port >= start && port <= end),
        )
        .map((port) => {
            const processes = processesOn(report, "tcp", port);
            const answer =
                processes.length === 0
                    ? ""
                    : `; ${list(processes, 3)} ${processes.length === 1 ? "answers" : "answer"} there`;
            return {
                id: `exposed-port:tcp:${port}`,
                severity: "high" as const,
                title: `Port ${port} is open to the internet`,
                detail: `Fastploy reached it from outside${answer}. Programs listening on every address are reachable unless a firewall blocks them.`,
                remedy:
                    facts.lockdown === "OFF"
                        ? "Choose Standard lockdown on the Security tab. Its firewall closes ports you did not open."
                        : "Make the program listen on a private address.",
            };
        });
    return [...tcp, ...udpListenerFindings(report, facts.privateNetworkUdpPort)];
}

/**
 * A port Fastploy opens to anyone that stays silent from outside, while the Server is up, is dropped before it
 * reaches the Server: a port nothing listens on refuses the connection instead. Only ports Fastploy still
 * opens count, so removing the rule or the App public port ends the finding.
 */
function blockedPortFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const ufw = report.firewall.ufwActive ? " ufw on the Server, or" : "";
    return (facts.scan?.blockedTcpPorts ?? [])
        .filter((port) => facts.intendedTcpPorts.some(([start, end]) => port >= start && port <= end))
        .map((port) => ({
            id: `blocked-port:tcp:${port}`,
            severity: "medium" as const,
            title: `Port ${port} is blocked before it reaches the Server`,
            detail: `Fastploy opens it to anyone, but the outside scan got no answer. Probably${ufw} your hosting provider's firewall drops it.`,
            remedy: `Allow TCP ${port} from anywhere in your hosting provider's firewall.`,
        }));
}

/** UDP cannot be scanned from outside, so a public UDP listener counts as open while no firewall runs. */
function udpListenerFindings(report: ServerSecurityReport, privateNetworkPort: number | null): SecurityFinding[] {
    if (hasFirewall(report)) return [];
    const ports = [
        ...new Set(
            report.listening
                .filter((listener) => listener.protocol === "udp" && listener.scope === "public")
                .map((listener) => listener.port)
                .filter((port) => !EXPECTED_PUBLIC_UDP_PORTS.has(port) && port !== privateNetworkPort),
        ),
    ];
    return ports.map((port) => ({
        id: `exposed-port:udp:${port}`,
        severity: "medium" as const,
        title: `UDP port ${port} listens on every address`,
        detail: `${list(processesOn(report, "udp", port), 3) || "A program"} accepts UDP traffic from the internet while no firewall filters it.`,
        remedy: "Choose Standard lockdown on the Security tab. Its firewall closes ports you did not open.",
    }));
}

function processesOn(report: ServerSecurityReport, protocol: "tcp" | "udp", port: number) {
    const names = report.listening
        .filter((listener) => listener.protocol === protocol && listener.port === port)
        .flatMap((listener) => listener.processes);
    return [...new Set(names)];
}

/** Whether a firewall filters incoming traffic: Fastploy's lockdown or ufw. */
export function hasFirewall(report: ServerSecurityReport) {
    return report.firewall.ufwActive || lockdownLoaded(report);
}

/**
 * Whether the lockdown's chain is loaded: the Agent says so, in generation 2's one table `inet fastploy` or generation
 * 1's `inet fastploy_access`. A report stored before Agents said it names generation 1's table.
 */
function lockdownLoaded({ firewall }: Pick<ServerSecurityReport, "firewall">) {
    return firewall.filtering ?? firewall.nftablesTables.includes("inet fastploy_access");
}

/** Whether a report shows Fastploy's table, and in it the lockdown's rules while a lockdown is on. */
export function reportsFirewall(report: Pick<ServerSecurityReport, "firewall">, lockdown: Lockdown) {
    return report.firewall.nftablesTables.includes("inet fastploy") && (lockdown === "OFF" || lockdownLoaded(report));
}

function firewallFindings(facts: ServerSecurityFacts): SecurityFinding[] {
    if (facts.firewallWorks === false) {
        return [
            {
                id: "firewall-not-loaded",
                severity: "critical",
                title: "The firewall isn't protecting this Server",
                detail: `Fastploy's rules are not loaded, so every listening program is reachable.${facts.applyError ? ` The last try failed: ${facts.applyError}` : ""}`,
                remedy: "Fastploy tries again by itself. If this stays, run `fastploy-agent repair` on the Server.",
            },
        ];
    }
    if (!facts.applyError) return [];
    return [
        {
            id: "lockdown-failed",
            severity: "high",
            title: "The lockdown could not be applied",
            detail: facts.applyError,
            remedy: "Fix the cause on the Server. Fastploy tries again within an hour, or at once when you choose Re-apply on the Security tab.",
        },
    ];
}

function lockdownOffFindings(_report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    if (facts.lockdown !== "OFF") return [];
    return [
        {
            id: "lockdown-off",
            severity: "medium",
            title: "The lockdown is off",
            detail: "No Fastploy firewall filters incoming traffic, and SSH and kernel settings are as the Server came.",
            remedy: "Choose Standard lockdown on the Security tab.",
        },
    ];
}

function systemFindings(report: ServerSecurityReport): SecurityFinding[] {
    const findings: SecurityFinding[] = [];
    if (report.timeSynchronized === false) {
        findings.push({
            id: "clock-not-synchronized",
            severity: "medium",
            title: "The clock is not synchronized",
            detail: "A drifting clock breaks HTTPS certificates, two-factor codes and log timelines.",
            remedy: "Run `timedatectl set-ntp true`.",
        });
    }
    if (report.rootDiskUsedPercent !== null && report.rootDiskUsedPercent >= 90) {
        findings.push({
            id: "disk-full",
            severity: "medium",
            title: `The system disk is ${report.rootDiskUsedPercent}% full`,
            detail: "Updates and logs fail when it fills up.",
            remedy: "Free up space or grow the disk.",
        });
    }
    // A scope only groups processes started elsewhere, such as an SSH login (session-c165.scope) or systemd-run;
    // it is no service, and systemd marks it failed when a process in it ended with an error.
    const failedServices = report.failedUnits.filter((unit) => !unit.endsWith(".scope"));
    if (failedServices.length > 0) {
        findings.push({
            id: "failed-services",
            severity: "low",
            title: `${count(failedServices.length, "system service")} failed`,
            detail: `${list(failedServices)} did not start or stopped with an error.`,
            remedy: "Check them with `systemctl status`.",
        });
    }
    return findings;
}

function kernelSettingFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const weaker = Object.entries(HARDENED_SYSCTLS)
        .filter(([name, values]) => name in report.sysctl && !values.includes(report.sysctl[name]))
        .map(([name]) => name);
    if (weaker.length === 0) return [];
    return [
        {
            id: "kernel-settings",
            severity: "low",
            title: `${count(weaker.length, "kernel network setting")} weaker than recommended`,
            detail: `${list(weaker, 3)} ${weaker.length === 1 ? "differs" : "differ"} from the hardened value.`,
            remedy:
                facts.lockdown === "OFF"
                    ? "Choose Standard lockdown on the Security tab."
                    : "Someone changed them after the lockdown. Choose Re-apply on the Security tab.",
        },
    ];
}

function reportFindings(report: ServerSecurityReport, facts: ServerSecurityFacts): SecurityFinding[] {
    const findings: SecurityFinding[] = [];
    if (facts.receivedAt && days(facts.receivedAt, facts.now) >= 1) {
        findings.push({
            id: "report-outdated",
            severity: "medium",
            title: "The security report is out of date",
            detail: `The Server last reported ${count(days(facts.receivedAt, facts.now), "day")} ago.`,
            remedy: "Check that the Server is online.",
        });
    }
    if (report.errors.length > 0) {
        findings.push({
            id: "report-incomplete",
            severity: "low",
            title: "Part of the security report could not be read",
            detail: list(report.errors, 3),
            remedy: "The rest of the report is current. Run `journalctl -u fastploy-agent` for details.",
        });
    }
    return findings;
}

const rules: Rule[] = [
    securityUpdateFindings,
    automaticUpdateFindings,
    restartFindings,
    osSupportFindings,
    sshFindings,
    accountFindings,
    fileModeFindings,
    exposedPortFindings,
    blockedPortFindings,
    lockdownOffFindings,
    systemFindings,
    kernelSettingFindings,
    reportFindings,
];

/** Every finding for one Server, most severe first. Before its first report, only its firewall's are known. */
export function findSecurityIssues(facts: ServerSecurityFacts): SecurityFinding[] {
    const { report } = facts;
    return [...firewallFindings(facts), ...(report ? rules.flatMap((rule) => rule(report, facts)) : [])].sort(
        (a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity),
    );
}

/** 100 with nothing to fix; each finding takes points by severity, down to 0. */
export function securityScore(findings: readonly SecurityFinding[]): number {
    return Math.max(0, 100 - findings.reduce((total, finding) => total + severityWeight[finding.severity], 0));
}

export function securityState(findings: readonly SecurityFinding[]): SecurityState {
    if (findings.some((finding) => finding.severity === "critical")) return "AT_RISK";
    if (findings.some((finding) => finding.severity === "high" || finding.severity === "medium")) {
        return "NEEDS_ATTENTION";
    }
    return "PROTECTED";
}
