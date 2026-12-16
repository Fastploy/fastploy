import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import TimeZoneProvider from "@/web/components/custom/time-zone-provider";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import TimeZoneRow from "./time-zone-card";

const AT = "2026-10-23T06:21:00Z";

function Opened() {
    const { formatDateTime } = useDateFormat();
    return <p>Opened {formatDateTime(AT)}</p>;
}

const options = Intl.DateTimeFormat.prototype.resolvedOptions;

function inBrowserZone(timeZone: string) {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...options.call(this), timeZone };
    });
}

beforeEach(() => {
    rememberPref("fp-local-zone", "");
    rememberPref("fp-time-zone", "local");
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

it("shows times in the browser's zone by default, and switches every one of them to UTC", () => {
    inBrowserZone("Europe/Paris");
    render(
        <TimeZoneProvider prefs={{ choice: "local", localZone: "Europe/Paris" }}>
            <TooltipProvider>
                <TimeZoneRow />
            </TooltipProvider>
            <Opened />
        </TimeZoneProvider>,
    );
    expect(screen.getByText("Opened 23 Oct 2026, 08:21 GMT+2")).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Your time zone" }).checked).toBe(true);
    expect(screen.getByText("This browser is in Europe/Paris")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "UTC" }));
    expect(screen.getByText("Opened 23 Oct 2026, 06:21 UTC")).toBeTruthy();
    expect(document.cookie).toContain("fp-time-zone=utc");
    // Picking what is already picked changes nothing.
    fireEvent.click(screen.getByRole("radio", { name: "UTC" }));
});

it("tells the server the browser's zone when it rendered with another", () => {
    inBrowserZone("America/New_York");
    render(
        <TimeZoneProvider prefs={{ choice: "local", localZone: undefined }}>
            <Opened />
        </TimeZoneProvider>,
    );
    expect(screen.getByText("Opened 23 Oct 2026, 02:21 EDT")).toBeTruthy();
    expect(document.cookie).toContain("fp-local-zone=America%2FNew_York");
});
