import { isPublicIpv4 } from "../utils/public-ipv4.utils";

/**
 * Where the outside scan reaches the Server: the address Cloudflare saw at enrollment, once the reachability probe
 * proved it reaches the Server itself. Behind NAT that address is the router's, so the Server is not scanned.
 */
export function scannedAddress(server: { reachability: string | null; observedPublicIpv4: string | null }) {
    const address = server.observedPublicIpv4;
    return server.reachability === "PUBLIC" && address && isPublicIpv4(address) ? address : null;
}
