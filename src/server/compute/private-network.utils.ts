const MESH_PORT = 51820;

/** None on a generation 1 Compute, which brings its own network. */
export function privateNetworkPort(compute: { generation: number }): number | null {
    return compute.generation === 2 ? MESH_PORT : null;
}
