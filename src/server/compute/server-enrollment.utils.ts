import * as z from "zod";
import type { AgentEnrollRequest } from "@/shared/agent-protocol/v1/enroll";
import { AgeRecipientUtils } from "./age-recipient.utils";
import { AgentIdentityUtils } from "./agent-identity.utils";

/** A DNS label, since it names the Server's private address and its units. */
const NODE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const SETUP_CODE_REFUSED = "The setup code is invalid, expired or already used.";

export class EnrollmentRefusedError extends Error {
    constructor(
        message: string,
        readonly status: 403 | 429 = 403,
    ) {
        super(message);
        this.name = EnrollmentRefusedError.name;
    }
}

type EnrollmentToken = {
    expiresAt: Date;
    compute: { generation: number; status: string; organization: { platformStatus: string } };
};

const TOKEN_REFUSALS: [(token: EnrollmentToken) => boolean, string][] = [
    [(token) => token.compute.generation !== 2, "This setup code is not for this Agent."],
    [(token) => token.compute.status === "DECOMMISSIONING", "This Compute is being removed."],
    [(token) => token.compute.organization.platformStatus === "SUSPENDED", "This Organization is suspended."],
];

/**
 * A spent code (`retry`) skips the expiry: its Server asking again with the same keys gets its earlier answer, which
 * the caller checks.
 */
export function refuseEnrollmentToken<T extends EnrollmentToken>(
    token: T | null,
    now: Date,
    { retry = false } = {},
): asserts token is T {
    if (!token || (!retry && token.expiresAt <= now)) throw new EnrollmentRefusedError(SETUP_CODE_REFUSED);
    const refusal = TOKEN_REFUSALS.find(([refuses]) => refuses(token));
    if (refusal) throw new EnrollmentRefusedError(refusal[1]);
}

export const ServerEnrollmentUtils = {
    /** Nothing is looked up before. */
    verifyProofs(request: AgentEnrollRequest) {
        const { identityKey, sealingKey } = request;
        if (!AgeRecipientUtils.isValid(sealingKey)) {
            throw new EnrollmentRefusedError("The sealing key is not an age X25519 recipient.");
        }
        const vouched = AgentIdentityUtils.verify(
            identityKey,
            AgentIdentityUtils.sealingKeyMessage(identityKey, sealingKey),
            request.sealingKeySignature,
        );
        const proven = AgentIdentityUtils.verify(
            identityKey,
            AgentIdentityUtils.enrollmentMessage(request.setupCode, identityKey, sealingKey),
            request.proof,
        );
        if (!vouched || !proven) throw new EnrollmentRefusedError("The enrollment proof does not verify.");
    },

    nodeName(hostname: string) {
        const name = hostname.trim().toLowerCase().split(".")[0] ?? "";
        if (!NODE_NAME.test(name)) {
            throw new EnrollmentRefusedError(
                `The Server's hostname "${hostname.slice(0, 64)}" cannot name a Server. Use lowercase letters, digits and hyphens.`,
            );
        }
        return name;
    },

    /** The outside probe decides later whether it is global. */
    observedIpv4(address: string | null) {
        const value = address?.trim() ?? "";
        return z.ipv4().safeParse(value).success ? value : null;
    },
};
