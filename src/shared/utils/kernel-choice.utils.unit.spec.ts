import { bootTarget, compareKernels, needsRestart } from "./kernel-choice.utils";

const failed = new Set(["7.0.0-42-generic"]);
const facts = (running: string, installed: string[], packages: string[] = []) => ({
    kernel: { running, newestInstalled: installed[0] ?? running, installed },
    restartRequired: { required: packages.length > 0, packages },
});

it("orders kernels by their numbers, as the boot loader does", () => {
    expect(compareKernels("7.0.0-100-generic", "7.0.0-42-generic")).toBeGreaterThan(0);
    expect(compareKernels("6.8.0-45-generic", "7.0.0-38-generic")).toBeLessThan(0);
    expect(compareKernels("7.0.0-38-generic", "7.0.0-38-generic")).toBe(0);
});

it("boots the newest kernel that never failed, which may be older than the one running", () => {
    expect(bootTarget(facts("7.0.0-38-generic", ["7.0.0-44-generic", "7.0.0-38-generic"]).kernel, failed)).toBe(
        "7.0.0-44-generic",
    );
    expect(bootTarget(facts("7.0.0-42-generic", ["7.0.0-42-generic", "7.0.0-38-generic"]).kernel, failed)).toBe(
        "7.0.0-38-generic",
    );
    expect(bootTarget(facts("7.0.0-42-generic", ["7.0.0-42-generic"]).kernel, failed)).toBeNull();
    // An older Agent names only the newest and the running kernel.
    expect(bootTarget({ running: "7.0.0-38-generic", newestInstalled: "7.0.0-42-generic" }, failed)).toBe(
        "7.0.0-38-generic",
    );
});

it("restarts for another kernel or waiting packages, but not for a kernel no Server boots", () => {
    expect(needsRestart(undefined, failed)).toBe(false);
    expect(needsRestart(facts("7.0.0-38-generic", ["7.0.0-44-generic", "7.0.0-38-generic"]), failed)).toBe(true);
    expect(needsRestart(facts("7.0.0-42-generic", ["7.0.0-42-generic", "7.0.0-38-generic"]), failed)).toBe(true);
    const onlyFailed = facts(
        "7.0.0-38-generic",
        ["7.0.0-42-generic", "7.0.0-38-generic"],
        ["linux-image-7.0.0-42-generic"],
    );
    expect(needsRestart(onlyFailed, failed)).toBe(false);
    expect(
        needsRestart({ ...onlyFailed, restartRequired: { required: true, packages: ["libc6", "linux-base"] } }, failed),
    ).toBe(true);
    expect(needsRestart({ ...onlyFailed, restartRequired: { required: true, packages: [] } }, failed)).toBe(true);
});
