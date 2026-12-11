import { eventNote, eventReasonCode, eventTitle } from "./app-events.utils";

describe("eventTitle", () => {
    it.each([
        ["PULLING", "Pulling the image.", "Downloading image"],
        ["STARTED", "The container started.", "Container started"],
        ["READY", "The container is ready.", "Ready"],
        ["EXITED", "The container exited with code 1; it starts again in 40s.", "Exited"],
        ["OOM_KILLED", "The container ran out of memory.", "Out of memory"],
        ["CHECK_FAILED", "The startup check fails: connection refused", "Startup check failed"],
        ["CHECK_FAILED", "The readiness check fails: answered 503", "Readiness check failed"],
        ["CHECK_FAILED", "answered 500", "Health check failed"],
        [
            "START_FAILED",
            "the image ghcr.io/acme/web could not be pulled: not found; Fastploy tries again in 20s.",
            "Image could not be downloaded",
        ],
        ["START_FAILED", "exec format error; Fastploy tries again in 20s.", "Could not start"],
        ["FAILED", "The Server cannot run it.", "Its Server can't run it"],
        ["STOPPED", "The container was stopped and removed.", "Stopped"],
        ["LOST", "Its Server no longer reports it: the container is gone.", "Gone from its Server"],
        [
            "REBALANCED",
            "Moves from web-1 to web-2, so the App's Replicas spread over the Compute's Servers.",
            "Moving to another Server",
        ],
        ["REBALANCED", "Stays on web-1: its replacement was not ready within 10 minutes.", "Stays on its Server"],
        ["SCALED_UP", "2 → 4 Replicas: CPU use was 140% of the CPU reserved, above the 70% target.", "Replicas added"],
        ["SCALED_DOWN", "4 → 2 Replicas: CPU use stayed below the 70% target for 5 minutes.", "Replicas removed"],
        [
            "SCALE_WAITING",
            "Autoscaling runs 3 Replicas of 4 until a Server has room.",
            "Waiting for room to add Replicas",
        ],
        ["SCALE_UNREAD", "Autoscaling keeps 2 Replicas.", "No CPU reading for autoscaling"],
        ["RESTORE_ELSEWHERE", "Restoring on web-1 from its Backups.", "Restoring on another Server"],
        ["RESTORED_ELSEWHERE", "Data up to 7 Dec 2026, 14:02:11 UTC.", "Restored on another Server"],
        ["RESTORE_ELSEWHERE_FAILED", "No space left on web-1.", "Restore on another Server failed"],
        [
            "RESTORE_ELSEWHERE_FAILED",
            "Fastploy did not restore it on another Server by itself: its archive lagged.",
            "Not restored on another Server",
        ],
        ["SOMETHING_NEW", "anything", "SOMETHING_NEW"],
        ["toString", "a reason that is also an Object property", "toString"],
    ])("%s: %s", (reason, note, title) => {
        expect(eventTitle(reason, note)).toBe(title);
    });
});

describe("eventReasonCode", () => {
    it("shows the kind beside a title that translates it", () => {
        expect(eventReasonCode("EXITED", "Exited")).toBe("EXITED");
        expect(eventReasonCode("SOMETHING_NEW", "SOMETHING_NEW")).toBeUndefined();
    });
});

describe("eventNote", () => {
    it("adds the Agent's message unless it only repeats the title", () => {
        expect(eventNote("Exited", "The container exited with code 1.")).toBe("The container exited with code 1.");
        expect(eventNote("Ready", "ready")).toBeUndefined();
        expect(eventNote("Ready", "  ")).toBeUndefined();
    });

    it("keeps the first 12 characters of container ids and drops image digests", () => {
        const id = "a".repeat(12) + "b".repeat(52);
        expect(eventNote("Could not start", `container ${id} exited`)).toBe(`container ${"a".repeat(12)}… exited`);
        expect(eventNote("Downloading image", `Pulled "web@sha256:${id}" in 1.2s`)).toBe('Pulled "web" in 1.2s');
    });
});
