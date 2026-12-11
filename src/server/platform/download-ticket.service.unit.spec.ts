import { DOWNLOAD_TICKET_MS } from "@/shared/contracts/app/app-storage";
import downloadTicketService from "./download-ticket.service";

describe("DownloadTicketService", () => {
    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "download-ticket-test-secret";
    });

    it("accepts a valid ticket only for its user", () => {
        const ticket = downloadTicketService.issue("user-1", "archive.tar.gz");

        expect(downloadTicketService.verify("user-1", ticket)).toBe("archive.tar.gz");
        expect(downloadTicketService.verify("user-2", ticket)).toBeNull();
    });

    it("rejects a modified ticket", () => {
        const ticket = downloadTicketService.issue("user-1", "archive.tar.gz");
        const modified = `${ticket.slice(0, -1)}${ticket.endsWith("a") ? "b" : "a"}`;

        expect(downloadTicketService.verify("user-1", modified)).toBeNull();
    });

    it("rejects an expired ticket", () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date("2026-07-15T12:00:00Z"));
            const ticket = downloadTicketService.issue("user-1", "archive.tar.gz");
            vi.advanceTimersByTime(DOWNLOAD_TICKET_MS + 1);

            expect(downloadTicketService.verify("user-1", ticket)).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});
