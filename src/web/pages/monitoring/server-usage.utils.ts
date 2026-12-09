import type { ServerMetricPoint } from "@/shared/model/metrics.model";

export function percentOf(used: number, capacity: number) {
    return capacity > 0 ? (used / capacity) * 100 : 0;
}

/** Each point as the shares of capacity in use, which stay comparable when a Server joins or leaves. */
export function serverChartRows(points: ServerMetricPoint[]) {
    return points.map((point) => ({
        at: point.at,
        cpu: percentOf(point.cpuCores, point.cpuCapacity),
        memory: percentOf(point.memoryBytes, point.memoryCapacity),
        disk: percentOf(point.diskUsedBytes, point.diskCapacity),
        networkIn: point.networkInBytesPerSecond,
        networkOut: point.networkOutBytesPerSecond,
    }));
}
