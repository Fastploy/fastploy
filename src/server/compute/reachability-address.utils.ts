import { BlockList, isIPv4 } from "node:net";
import { isPublicAddress } from "../utils/outbound-hostname.utils";

/**
 * The probe sends only to a global unicast IPv4 address, so it can never be aimed at a private network or the control
 * plane's own. IPv6 is never probed.
 */

/** An entry that is not a CIDR is ignored. */
export function parseAllowed(value: string | undefined): BlockList {
    const allowed = new BlockList();
    for (const entry of (value ?? "").split(",")) {
        const [base = "", bits = ""] = entry.trim().split("/");
        if (isIPv4(base) && /^\d{1,2}$/.test(bits) && Number(bits) <= 32) allowed.addSubnet(base, Number(bits), "ipv4");
    }
    return allowed;
}

export function isProbeable(address: string, allowed: BlockList = new BlockList()) {
    if (!isIPv4(address)) return false;
    return allowed.check(address, "ipv4") || isPublicAddress(address);
}
