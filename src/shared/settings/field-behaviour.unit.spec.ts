import { describeSaved, fieldBehaviour, savedNoticeOf } from "./field-behaviour";

it("says to deploy when any saved field waits for a deploy, worded for how many changes were saved", () => {
    const notice = savedNoticeOf(["cpuLimit", "replicas"]);
    expect(describeSaved(notice, 1)).toBe("Deploy the App to apply the change.");
    expect(describeSaved(notice, 2)).toBe("Deploy the App to apply the changes.");
});

it("keeps a fixed second line whatever the count, and none when there is none", () => {
    expect(describeSaved("Previews use them from their next Deployment.", 1)).toBe(
        "Previews use them from their next Deployment.",
    );
    expect(describeSaved(undefined, 3)).toBeUndefined();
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
    expect(describeSaved(savedNoticeOf(["cpuLimit"]), 1)).toBe("Applied.");
    expect(describeSaved(savedNoticeOf(["cpuLimit", "replicas"]), 2)).toBe("Applied without a restart.");
    expect(describeSaved(savedNoticeOf([]), 0)).toBe("Applied.");
});
