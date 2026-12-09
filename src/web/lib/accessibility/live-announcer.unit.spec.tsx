import { act, fireEvent, render, screen } from "@testing-library/react";
import { LiveAnnouncer, useAnnounce } from "./live-announcer";

function Saver() {
    const announce = useAnnounce();
    return (
        <>
            <button type="button" onClick={() => announce("Name saved")}>
                Save
            </button>
            <button type="button" onClick={() => announce("Deployment failed", "assertive")}>
                Fail
            </button>
        </>
    );
}

describe("LiveAnnouncer", () => {
    it("announces politely or at once, and the same message again when it happens again", () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        render(
            <LiveAnnouncer>
                <Saver />
            </LiveAnnouncer>,
        );
        const polite = screen.getByTestId("live-polite");
        const assertive = screen.getByTestId("live-assertive");
        expect(polite.getAttribute("aria-live")).toBe("polite");
        expect(assertive.getAttribute("aria-live")).toBe("assertive");

        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        act(() => {
            vi.advanceTimersByTime(50);
        });
        expect(polite.textContent).toBe("Name saved");
        // Emptied first, so a screen reader hears the repeat.
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(polite.textContent).toBe("");
        act(() => {
            vi.advanceTimersByTime(50);
        });
        expect(polite.textContent).toBe("Name saved");

        fireEvent.click(screen.getByRole("button", { name: "Fail" }));
        act(() => {
            vi.advanceTimersByTime(50);
        });
        expect(assertive.textContent).toBe("Deployment failed");
        expect(polite.textContent).toBe("Name saved");
    });
});
