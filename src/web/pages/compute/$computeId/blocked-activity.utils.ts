/** One hue, light to strong, by share of the busiest country; no traffic stays the map's plain land. */
export const ACTIVITY_STEPS = ["fill-info/20", "fill-info/35", "fill-info/55", "fill-info/75", "fill-info"] as const;

/** The step of a count, on a square-root scale so a few busy countries do not wash out the rest. */
export function activityStep(packets: number, most: number) {
    if (packets <= 0 || most <= 0) return undefined;
    const share = Math.sqrt(packets / most);
    return ACTIVITY_STEPS[Math.min(ACTIVITY_STEPS.length - 1, Math.floor(share * ACTIVITY_STEPS.length))];
}
