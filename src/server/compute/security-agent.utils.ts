import { needsBinaryUpdate } from "./agent-version.utils";

const SECURITY_AGENT_VERSION = "0.3.0";

const BLOCKING_AGENT_VERSION = "0.6.0";

export function agentSupportsSecurity(version: string | null) {
    return atLeast(version, SECURITY_AGENT_VERSION);
}

export function agentSupportsBlocking(version: string | null) {
    return atLeast(version, BLOCKING_AGENT_VERSION);
}

function atLeast(version: string | null, minimum: string) {
    try {
        return !needsBinaryUpdate("Server Agent", version, minimum);
    } catch {
        return false;
    }
}
