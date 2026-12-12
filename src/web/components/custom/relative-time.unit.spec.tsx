import { cleanup, render, screen } from "@testing-library/react";
import { TimeZoneContext } from "@/web/lib/hooks/use-date-format";
import { RelativeTime } from "./relative-time";

const zone = (timeZone: string) => ({
    choice: "local" as const,
    localZone: timeZone,
    timeZone,
    choose: () => undefined,
});

describe("RelativeTime", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-09-16T12:00:00Z"));
    });
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    it("says how long ago in words, with the full time in the person's zone on hover", () => {
        render(
            <TimeZoneContext.Provider value={zone("Europe/Paris")}>
                <RelativeTime at="2026-09-16T11:55:00Z" />
            </TimeZoneContext.Provider>,
        );
        const time = screen.getByText("5 minutes ago");
        expect(time.tagName).toBe("TIME");
        expect(time.getAttribute("dateTime")).toBe("2026-09-16T11:55:00.000Z");
        expect(time.getAttribute("title")).toBe("16 Sep 2026, 13:55 GMT+2");
    });

    it("reads a Date as a string does, and shows nothing for what is not a date", () => {
        const { container } = render(
            <>
                <RelativeTime at={new Date("2026-09-16T09:30:00Z")} />
                <RelativeTime at="not a date" />
            </>,
        );
        expect(screen.getByText("2 hours ago").getAttribute("title")).toBe("16 Sep 2026, 09:30 UTC");
        expect(container.querySelectorAll("time")).toHaveLength(1);
    });
});
