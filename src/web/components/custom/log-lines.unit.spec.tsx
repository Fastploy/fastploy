import { cleanup, render, screen } from "@testing-library/react";
import { AppLogParser } from "@/shared/utils/app-log.utils";
import { fastployNotice } from "@/shared/utils/technical-details.utils";
import { TimeZoneContext } from "@/web/lib/hooks/use-date-format";
import { LogLines } from "./log-lines";

afterEach(cleanup);

describe("LogLines", () => {
    it("shows a notice's first line plainly and folds its raw text under Technical details", () => {
        const lines = new AppLogParser().push(
            fastployNotice("The Server couldn't download the image shop:1.\nfailed to resolve reference"),
        );
        const { container } = render(<LogLines lines={lines} placeholder="No logs" />);
        const [plain, technical] = container.children;
        expect(plain.textContent).toContain("[Fastploy] The Server couldn't download the image shop:1.");
        expect(plain.querySelector("details")).toBeNull();
        const details = technical.querySelector("details");
        expect(details?.open).toBe(false);
        expect(details?.querySelector("summary")?.textContent).toBe("Technical details");
        expect(details?.querySelector("pre")?.textContent).toBe("failed to resolve reference");
        expect(screen.queryByText(/Technical details:/)).toBeNull();
    });

    it("shows each line's time in the zone times show in, with the full time and zone on hover", () => {
        vi.useFakeTimers({ now: Date.parse("2026-10-23T12:00:00Z"), toFake: ["Date"] });
        const lines = new AppLogParser().push("2026-10-23T06:21:07.000Z started\n2026-10-21T06:21:07.000Z earlier\n");
        const setting = {
            choice: "local" as const,
            localZone: "Europe/Paris",
            timeZone: "Europe/Paris",
            choose: vi.fn(),
        };
        render(
            <TimeZoneContext value={setting}>
                <LogLines lines={lines} placeholder="No logs" />
            </TimeZoneContext>,
        );
        expect(screen.getByText("08:21:07").getAttribute("title")).toBe("23 Oct 2026, 08:21:07 GMT+2");
        expect(screen.getByText("21 Oct 08:21:07")).toBeTruthy();
        vi.useRealTimers();
    });
});
