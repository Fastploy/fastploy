/** CPU in cores at a precision people read: 0.12 cores, never 0.12345 Cores. */
export function formatCores(cores: number) {
    return cores > 0 && cores < 0.01 ? "under 0.01 cores" : `${Number(cores.toFixed(2))} cores`;
}
