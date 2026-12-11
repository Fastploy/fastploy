import crypto from "node:crypto";
import { DOWNLOAD_TICKET_MS } from "@/shared/contracts/app/app-storage";

class DownloadTicketService {
    issue(userId: string, fileName: string): string {
        const payload = Buffer.from(
            JSON.stringify({ userId, fileName, expiresAt: Date.now() + DOWNLOAD_TICKET_MS }),
        ).toString("base64url");
        return `${payload}.${this.sign(payload)}`;
    }

    verify(userId: string, ticket: string): string | null {
        try {
            const [payload, signature] = ticket.split(".", 2);
            if (!payload || !signature) return null;
            const expected = Buffer.from(this.sign(payload));
            const received = Buffer.from(signature);
            if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return null;
            const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
                userId?: unknown;
                fileName?: unknown;
                expiresAt?: unknown;
            };
            return value.userId === userId &&
                typeof value.fileName === "string" &&
                typeof value.expiresAt === "number" &&
                value.expiresAt > Date.now()
                ? value.fileName
                : null;
        } catch {
            return null;
        }
    }

    private sign(payload: string): string {
        const secret = process.env.BETTER_AUTH_SECRET;
        if (!secret) throw new Error("BETTER_AUTH_SECRET is required for download tickets.");
        return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    }
}

const downloadTicketService = new DownloadTicketService();
export default downloadTicketService;
