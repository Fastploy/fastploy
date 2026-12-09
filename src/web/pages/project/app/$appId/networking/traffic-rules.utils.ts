import { type TrafficRuleType, trafficRule } from "@/shared/model/traffic-rule.model";

/** One word per rule, for this card and the canvas. */
export const trafficRuleLabels: Record<TrafficRuleType, string> = {
    ALLOW_ALL: "Open",
    ENVIRONMENT_ONLY: "This Environment",
    INTERNET_ONLY: "Internet only",
    DENY_ALL: "Closed",
};

/** The rule in force: an unknown value is closed, as the server reads it. */
export function ruleInForce(value: string): TrafficRuleType {
    return trafficRule.safeParse(value).data ?? "DENY_ALL";
}
