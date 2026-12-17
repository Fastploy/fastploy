import { useUsageThresholds } from "@/web/lib/hooks/use-usage-thresholds";
import { DEFAULT_LEVELS, type UsageLevels } from "./compute-view.utils";

/** Where each meter takes the warn colour: the Organization's Usage Alert level where it is on, else the product's. */
export function useUsageLevels(): UsageLevels {
    const set = useUsageThresholds();
    return {
        cpu: set.cpu ?? DEFAULT_LEVELS.cpu,
        memory: set.memory ?? DEFAULT_LEVELS.memory,
        disk: set.disk ?? DEFAULT_LEVELS.disk,
    };
}
