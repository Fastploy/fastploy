import dataAccess from "../adapters/db.client";

/**
 * Each Compute's failed kernels with why: those no Server boots, and those that failed on one of its own Servers. A
 * Server's report is one organization's word, so what failed there never keeps another's Servers off a kernel.
 */
export async function failedKernelsByCompute(
    computeIds: string[],
): Promise<(computeId: string) => Map<string, string>> {
    const [everywhere, own] = await Promise.all([
        dataAccess.client.failedKernel.findMany({ select: { release: true, reason: true } }),
        dataAccess.client.computeFailedKernel.findMany({
            where: { computeId: { in: computeIds } },
            select: { computeId: true, release: true, reason: true },
        }),
    ]);
    return (computeId) =>
        new Map(
            [...own.filter((kernel) => kernel.computeId === computeId), ...everywhere].map(({ release, reason }) => [
                release,
                reason,
            ]),
        );
}

export async function failedKernels(computeId: string): Promise<Set<string>> {
    const reasonsOf = await failedKernelsByCompute([computeId]);
    return new Set(reasonsOf(computeId).keys());
}

export async function recordFailedKernel(computeId: string, release: string | null, reason: string) {
    if (!release) return;
    console.warn(`[SystemUpdates] Kernel ${release} failed on Compute ${computeId}. ${reason}`);
    await dataAccess.client.computeFailedKernel.createMany({
        data: [{ computeId, release, reason }],
        skipDuplicates: true,
    });
}
