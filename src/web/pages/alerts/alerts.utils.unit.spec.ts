import type { AlertKind } from "@prisma/client";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import {
    alertEmailState,
    alertQueues,
    chunked,
    notifiesOnResolve,
    openLabel,
    resolvesWhen,
    splitSubject,
    unreadLine,
} from "./alerts.utils";

const alert = (kind: AlertKind, subjectName: string, appId: string | null = null, path = "/") =>
    ({
        id: "a",
        kind,
        subjectName,
        appId,
        path,
        detail: "",
        openedAt: new Date(),
        resolvedAt: null,
        read: false,
    }) satisfies AlertRow;

describe("splitSubject", () => {
    it.each([
        [
            "an App's",
            alert("DEPLOYMENT_FAILED", "api (Parcelwise · Production)", "app"),
            "api",
            "Parcelwise · Production",
        ],
        [
            "a Volume's",
            alert("VOLUME_FULL", "/data of api (Parcelwise · Production)", "app"),
            "/data of api",
            "Parcelwise · Production",
        ],
        [
            "an App's Backup",
            alert("BACKUP_FAILED", "Nightly (Parcelwise · Production)", "app"),
            "Nightly",
            "Parcelwise · Production",
        ],
        ["a Server's", alert("SERVER_OFFLINE", "Server fsn-3 on Compute Falkenstein"), "fsn-3", "Compute Falkenstein"],
        [
            "a Server's, brackets in the Compute",
            alert("SERVER_DISK_HIGH", "Server fsn-3 on Compute Hetzner (EU)"),
            "fsn-3",
            "Compute Hetzner (EU)",
        ],
        [
            "an unnamed Server's",
            alert("SYSTEM_UPDATE_FAILED", "A Server on Compute Falkenstein"),
            "A Server",
            "Compute Falkenstein",
        ],
        ["a Compute's", alert("COMPUTE_CREDENTIALS_EXPIRING", "Compute Office (rack 2)"), "Office (rack 2)", "Compute"],
        [
            "a Server's unknown Volume image",
            alert("VOLUME_UNHEALTHY", "Server fsn-3 on Compute Falkenstein"),
            "fsn-3",
            "Compute Falkenstein",
        ],
        [
            "a Server's stored the older way",
            alert("SERVER_OFFLINE", "fsn-3 (Falkenstein)"),
            "fsn-3",
            "Compute Falkenstein",
        ],
        [
            "a Server's stored the older way, brackets in the Compute",
            alert("VOLUME_UNHEALTHY", "fsn-3 (Hetzner (EU))"),
            "fsn-3",
            "Compute Hetzner (EU)",
        ],
    ])("splits %s subject", (_, row, name, where) => {
        expect(splitSubject(row)).toEqual({ name, where });
    });

    it.each([
        ["a Backup without an App", alert("BACKUP_FAILED", "Nightly (offsite)")],
        ["a Domain", alert("CERTIFICATE_FAILED", "parcelwise.io")],
        ["an App-less name that reads like a Compute", alert("CRON_JOB_FAILED", "Compute Office")],
    ])("keeps %s whole", (_, row) => {
        expect(splitSubject(row)).toEqual({ name: row.subjectName });
    });
});

describe("openLabel", () => {
    it("names where the action leads", () => {
        expect(openLabel(alert("SERVER_SIGN_IN", "Server fsn-3 on Compute Hetzner (EU)"))).toBe(
            "Open Compute Hetzner (EU)",
        );
        expect(
            openLabel(
                alert(
                    "SERVER_SIGN_IN",
                    "Server eu-server-2 on Compute eu-server-1",
                    null,
                    "/compute/c-1?tabName=security",
                ),
            ),
        ).toBe("Open Security");
        expect(openLabel(alert("COMPUTE_CREDENTIALS_EXPIRING", "Compute Office"))).toBe("Open Compute Office");
        expect(openLabel(alert("BACKUP_OVERDUE", "Nightly (Parcelwise · Production)", "app"))).toBe("Open Backups");
        expect(openLabel(alert("BACKUP_CLEANUP_FAILED", "Own bucket"))).toBe("Open Integrations");
        expect(openLabel(alert("DEPLOYMENT_FAILED", "api (Parcelwise · Production)", "app"))).toBe("Open api");
        expect(openLabel(alert("CERTIFICATE_EXPIRING", "parcelwise.io"))).toBe("Open parcelwise.io");
    });

    it("opens the Server the title names, not its Compute of the same family of names", () => {
        const offline = alert(
            "SERVER_OFFLINE",
            "Server eu-server-2 on Compute eu-server-1",
            null,
            "/compute/c-1?server=eu-server-2",
        );
        expect(splitSubject(offline)).toEqual({ name: "eu-server-2", where: "Compute eu-server-1" });
        expect(openLabel(offline)).toBe("Open Server eu-server-2");
    });

    it("names the Compute when the link opens the whole Compute", () => {
        const offline = alert("SERVER_OFFLINE", "Server eu-server-2 on Compute eu-server-1", null, "/compute/c-1");
        expect(openLabel(offline)).toBe("Open Compute eu-server-1");
    });
});

describe("what closes an Alert", () => {
    it("says it per kind, and that a sign-in only tells when it opens", () => {
        expect(resolvesWhen("SERVER_SIGN_IN")).toBe("Closes 24 hours after the last sign-in.");
        expect(resolvesWhen("CRON_JOB_FAILED")).toBe("Resolves when the next one succeeds.");
        expect(resolvesWhen("BACKUP_FAILED")).toMatch(/after a failed Test restore the next test, succeeds\.$/);
        expect(resolvesWhen("VOLUME_FULL")).toBe("Resolves on its own when the problem is gone.");
        expect(notifiesOnResolve("SERVER_SIGN_IN")).toBe(false);
        expect(notifiesOnResolve("DEPLOYMENT_FAILED")).toBe(true);
    });
});

describe("alertEmailState", () => {
    const data = (organization: boolean, emailAvailable: boolean) => ({
        data: { emailAvailable, alertEmails: { organization } },
    });
    it("reads the Organization's Alert emails for an admin, and gives anyone else the general rule", () => {
        expect(alertEmailState(false, {})).toBe("general");
        expect(alertEmailState(true, {})).toBe("loading");
        expect(alertEmailState(true, { error: new Error("no") })).toBe("general");
        expect(alertEmailState(true, data(false, true))).toBe("off");
        expect(alertEmailState(true, data(true, false))).toBe("unavailable");
        expect(alertEmailState(true, data(true, true))).toBe("on");
    });
});

it("chunks ids by 200", () => {
    const ids = Array.from({ length: 450 }, (_, index) => String(index));
    expect(chunked(ids).map((chunk) => chunk.length)).toEqual([200, 200, 50]);
});

describe("unreadLine", () => {
    const row = (read: boolean) => [{ read }] as never;
    it("says how many are read and unread", () => {
        expect(unreadLine([])).toBe("Nothing open");
        expect(unreadLine([row(false), row(false)])).toBe("2 unread");
        expect(unreadLine([row(false), row(true)])).toBe("1 unread · 1 read");
        expect(unreadLine([row(true)])).toBe("All 1 read");
    });
});

describe("alertQueues", () => {
    it("lists the newest resolved first, by when each resolved rather than when it opened", () => {
        const resolved = (id: string, openedDaysAgo: number, resolvedDaysAgo: number) => ({
            ...alert("DEPLOYMENT_FAILED", "api (Shop · Production)", "app"),
            id,
            openedAt: new Date(Date.now() - openedDaysAgo * 86_400_000),
            resolvedAt: new Date(Date.now() - resolvedDaysAgo * 86_400_000),
        });
        const { resolved: rows } = alertQueues([resolved("late", 6, 5), resolved("early", 7, 3)], new Set());
        expect(rows.map(([row]) => row.id)).toEqual(["early", "late"]);
    });
});
