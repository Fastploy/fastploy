import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import type { SecurityFinding, SecurityState } from "@/shared/utils/server-security-findings.utils";

/** Dates are ISO strings. */
export type ServerSecurityView = {
    nodeId: string;
    name: string;
    publicIpv4: string | null;
    /**
     * NOT_INSTALLED until its install finished; WAITING until the first report arrives; UPDATE_AGENT when the Server
     * Agent is too old to send one.
     */
    status: "NOT_INSTALLED" | "WAITING" | "UPDATE_AGENT" | "REPORTED";
    install: ServerInstallState | null;
    receivedAt: string | null;
    scannedAt: string | null;
    /** Ports the last outside scan reached; null before the first scan. */
    openTcpPorts: number[] | null;
    /** SSH as the current report has it; null without a report, or when the report is out of date. */
    ssh: ServerSshState | null;
    /** A check someone asked for has not come back yet. */
    checking: boolean;
    score: number;
    state: SecurityState;
    findings: SecurityFinding[];
    summary: ServerSecuritySummary | null;
};

/** SSH is off, accepts keys only, or still accepts passwords: on purpose, or kept because no account has a key. */
export type ServerSshState = "OFF" | "KEYS_ONLY" | "PASSWORDS" | "PASSWORDS_KEPT";

export type ServerSecuritySummary = {
    os: string;
    kernel: string;
    uptimeSeconds: number;
    securityUpdates: number;
    otherUpdates: number;
    automaticUpdates: boolean;
    restartRequired: boolean;
    sshActive: boolean;
    sshPasswordLogin: boolean;
    firewall: boolean;
    /** Ports the outside scan reached, each with what opened it on purpose, or null when nothing did. */
    openTcpPorts: { port: number; purpose: string | null }[];
    /** Programs listening on every address, from the Server's own list. */
    publicListeners: { protocol: "tcp" | "udp"; port: number; processes: string[] }[];
};

export type ComputeSecurityView = {
    servers: ServerSecurityView[];
    /** The lowest score of any Server that reported: a Compute is as exposed as its weakest Server. */
    score: number | null;
    state: SecurityState | null;
    counts: Record<SecurityFinding["severity"], number>;
};
