import { fieldBehaviour, savedNoticeOf } from "./field-behaviour";

it("says to deploy when any saved field waits for a deploy", () => {
    expect(savedNoticeOf(["cpuLimit", "replicas"])).toBe("Deploy the App to apply them.");
});

it("seeds every resources field from today's behaviour: each waits for a deploy", () => {
    expect(new Set(Object.values(fieldBehaviour))).toEqual(new Set(["staged"]));
});

it("says applied for fields that take effect at once, and without a restart for those that do not restart", () => {
    const original = { ...fieldBehaviour };
    onTestFinished(() => {
        Object.assign(fieldBehaviour, original);
    });
    Object.assign(fieldBehaviour, { cpuLimit: "live", replicas: "noRestart" });
    expect(savedNoticeOf(["cpuLimit"])).toBe("Applied.");
    expect(savedNoticeOf(["cpuLimit", "replicas"])).toBe("Applied without a restart.");
    expect(savedNoticeOf([])).toBe("Applied.");
});
