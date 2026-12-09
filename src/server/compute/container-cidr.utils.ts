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
};
