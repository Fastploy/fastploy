import { USAGE_ALERT_KINDS, usageAlertRules, usageAlertSettingsZodModel } from "./usage-alert.model";

it("lists every kind in order, saved settings over the defaults", () => {
    const rules = usageAlertRules([{ kind: "APP_SLOW_RESPONSES", enabled: false, threshold: 1, minutes: 3 }]);
    expect(rules.map(({ kind }) => kind)).toEqual([...USAGE_ALERT_KINDS]);
    expect(rules[0]).toEqual({ kind: "SERVER_CPU_HIGH", enabled: true, threshold: 90, minutes: 10 });
    expect(rules.at(-1)).toEqual({ kind: "APP_SLOW_RESPONSES", enabled: false, threshold: 1, minutes: 3 });
});

it("accepts levels within each kind's range and windows of up to an hour", () => {
    const parse = (rule: object) => usageAlertSettingsZodModel.safeParse({ rules: [rule] });
    expect(parse({ kind: "SERVER_CPU_HIGH", enabled: true, threshold: 80, minutes: 60 }).success).toBe(true);
    const tooHigh = parse({ kind: "SERVER_CPU_HIGH", enabled: true, threshold: 120, minutes: 5 });
    expect(tooHigh.error?.issues).toEqual([
        expect.objectContaining({ path: ["rules", 0, "threshold"], message: "Between 10 and 100%" }),
    ]);
    const slow = parse({ kind: "APP_SLOW_RESPONSES", enabled: true, threshold: 0.01, minutes: 5 });
    expect(slow.error?.issues[0].message).toBe("Between 0.05 and 60 s");
    expect(parse({ kind: "SERVER_CPU_HIGH", enabled: true, threshold: 80, minutes: 61 }).success).toBe(false);
});
