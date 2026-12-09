import * as z from "zod";

export const trafficRule = z.enum(["ALLOW_ALL", "INTERNET_ONLY", "ENVIRONMENT_ONLY", "DENY_ALL"]);
export type TrafficRuleType = z.infer<typeof trafficRule>;
