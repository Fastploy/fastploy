import { BlockList } from "node:net";

/** Each Server's container subnet is a /23 of the Compute's container network, 10.42.0.0/16. */
const SUBNETS = 128;

export const ContainerCidrUtils = {
    firstFreeSubnet(taken: readonly (string | null)[]) {
        const used = new Set(taken);
        for (let index = 0; index < SUBNETS; index += 1) {
            const subnet = `10.42.${2 * index}.0/23`;
            if (!used.has(subnet)) return subnet;
        }
        return undefined;
    },

    /**
     * The address a Server reports for one of its containers, or null when its subnet doesn't hold it: the Compute's
     * Servers balance over it and give its App's Traffic rules to it.
     */
    ownAddress(subnet: string | null, address: string | null) {
        const [network, prefix] = subnet?.split("/") ?? [];
        if (!network || !address) return null;
        const own = new BlockList();
        own.addSubnet(network, Number(prefix));
        return own.check(address) ? address : null;
    },
};
