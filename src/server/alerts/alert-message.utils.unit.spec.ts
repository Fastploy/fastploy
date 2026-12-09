vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn() } }));

import { alertEmail, alertWebhookMessage } from "./alert-message.utils";

const alert = {
    id: "alert-1",
    kind: "SERVER_OFFLINE" as const,
    subjectName: "node-1 (Production)",
    detail: "Fastploy has not heard from this Server since 25 Sep 2026, 11:50 UTC. Apps on other Servers keep running.",
    path: "/compute/compute-1",
    openedAt: new Date("2026-09-25T11:55:00Z"),
    resolvedAt: null,
    organizationName: "Acme",
    app: null,
    compute: { id: "compute-1", name: "Production" },
};

const volumeAlert = {
    ...alert,
    kind: "VOLUME_UNHEALTHY" as const,
    subjectName: "/var/lib/fp-postgres of PostgreSQL",
    detail: "Every copy of this Volume failed, so its App can't use it. Restore it from a Backup.\nrobustness: faulted\nstate: <attached>",
    path: "/p-1/env-1/app-1/storage",
    app: {
        id: "app-1",
        name: "PostgreSQL",
        project: { id: "project-1", name: "Shop" },
        environment: { id: "environment-1", name: "staging" },
    },
    compute: { id: "compute-1", name: "internal-compute" },
};

const resolvedAt = new Date("2026-09-25T13:10:00Z");

describe("Alert emails", () => {
    it("names the problem and where it is, links to its page and says how to stop the emails", () => {
        const email = alertEmail(alert, "OPENED", "https://fastploy.example");
        expect(email.subject).toBe("Server offline: node-1 (Production)");
        expect(email.text).toBe(
            [
                "Server offline: node-1 (Production)",
                alert.detail,
                "Compute: Production\nOrganization: Acme\nOpened: 25 Sep 2026, 11:55 UTC",
                "Open in Fastploy: https://fastploy.example/compute/compute-1",
                "You receive this email as an owner or admin of Acme. Turn Alert emails off in Settings > Notifications.\nhttps://fastploy.example/settings/notifications",
            ].join("\n\n"),
        );
        expect(email.html).toContain('<a href="https://fastploy.example/compute/compute-1">');
        expect(email.html).toContain('<a href="https://fastploy.example/settings/notifications">');
    });

    it("names the App, Project, Environment and Compute, and sets the technical lines apart", () => {
        const email = alertEmail(volumeAlert, "OPENED", undefined);
        expect(email.text).toBe(
            [
                "Volume at risk: /var/lib/fp-postgres of PostgreSQL",
                "Every copy of this Volume failed, so its App can't use it. Restore it from a Backup.",
                "Technical details:\n    robustness: faulted\n    state: <attached>",
                "App: PostgreSQL\nProject: Shop\nEnvironment: Staging\nCompute: internal-compute\nOrganization: Acme\nOpened: 25 Sep 2026, 11:55 UTC",
                "You receive this email as an owner or admin of Acme. Turn Alert emails off in Settings > Notifications.",
            ].join("\n\n"),
        );
        expect(email.html).toContain("<p>Every copy of this Volume failed, so its App can&#39;t use it.");
        expect(email.html).toContain(
            '<p>Technical details</p><pre style="font-family:monospace;white-space:pre-wrap">robustness: faulted\nstate: &lt;attached&gt;</pre>',
        );
        expect(email.html).toContain(
            "App: PostgreSQL<br>Project: Shop<br>Environment: Staging<br>Compute: internal-compute",
        );
    });

    it("says when a resolved Alert resolved, how long it was open and what was wrong, without the fix", () => {
        const email = alertEmail({ ...volumeAlert, resolvedAt }, "RESOLVED", "https://fastploy.example");
        expect(email.subject).toBe("Resolved: Volume at risk: /var/lib/fp-postgres of PostgreSQL");
        expect(email.text).toContain(
            [
                "Resolved: Volume at risk: /var/lib/fp-postgres of PostgreSQL",
                "Resolved at 25 Sep 2026, 13:10 UTC, 1 hour after it opened.",
                "Was: Every copy of this Volume failed, so its App can't use it.",
                "App: PostgreSQL",
            ].join("\n\n"),
        );
        expect(email.text).not.toContain("Restore it from a Backup");
        expect(email.text).not.toContain("Technical details");
        expect(email.html).toContain("<p>Was: Every copy of this Volume failed, so its App can&#39;t use it.</p>");
    });

    it("leaves out an empty detail", () => {
        const opened = alertEmail({ ...alert, detail: "" }, "OPENED", undefined);
        expect(opened.text.split("\n\n")[1]).toBe(
            "Compute: Production\nOrganization: Acme\nOpened: 25 Sep 2026, 11:55 UTC",
        );
        const resolved = alertEmail({ ...alert, detail: "", resolvedAt }, "RESOLVED", undefined);
        expect(resolved.text).not.toContain("Was:");
    });

    it("escapes names in HTML, keeps the subject on one line, and leaves links out without PUBLIC_URL", () => {
        const hostile = { ...alert, subjectName: "<img src=x>\r\nBcc: victim@example.com", organizationName: "A&B" };
        const email = alertEmail(hostile, "OPENED", undefined);
        expect(email.subject).toBe("Server offline: <img src=x> Bcc: victim@example.com");
        expect(email.html).toContain("&lt;img src=x&gt;");
        expect(email.html).not.toContain("<img");
        expect(email.html).toContain("Organization: A&amp;B");
        expect(email.html).not.toContain("<a ");
        expect(email.text).not.toContain("Open in Fastploy");
        expect(email.text.endsWith("Turn Alert emails off in Settings > Notifications.")).toBe(true);
    });
});

describe("Alert webhook messages", () => {
    it("carries a readable text, where the Alert is, and its detail whole and split", () => {
        expect(alertWebhookMessage(volumeAlert, "OPENED", "https://fastploy.example")).toEqual({
            event: "alert.opened",
            text: [
                "Volume at risk: /var/lib/fp-postgres of PostgreSQL",
                "Every copy of this Volume failed, so its App can't use it. Restore it from a Backup.",
                "robustness: faulted\nstate: <attached>",
                "App: PostgreSQL · Project: Shop · Environment: Staging · Compute: internal-compute",
                "https://fastploy.example/p-1/env-1/app-1/storage",
            ].join("\n"),
            organization: "Acme",
            app: { id: "app-1", name: "PostgreSQL" },
            project: { id: "project-1", name: "Shop" },
            environment: { id: "environment-1", name: "staging" },
            compute: { id: "compute-1", name: "internal-compute" },
            alert: {
                id: "alert-1",
                kind: "VOLUME_UNHEALTHY",
                title: "Volume at risk",
                subject: "/var/lib/fp-postgres of PostgreSQL",
                summary: "Every copy of this Volume failed, so its App can't use it. Restore it from a Backup.",
                technicalDetails: "robustness: faulted\nstate: <attached>",
                detail: volumeAlert.detail,
                url: "https://fastploy.example/p-1/env-1/app-1/storage",
                openedAt: "2026-09-25T11:55:00.000Z",
                resolvedAt: null,
            },
        });
    });

    it("marks a resolution without the fix, has null for what the Alert has no part of, and works without PUBLIC_URL", () => {
        const message = alertWebhookMessage({ ...alert, resolvedAt }, "RESOLVED", undefined);
        expect(message).toMatchObject({
            event: "alert.resolved",
            text: [
                "Resolved: Server offline: node-1 (Production)",
                "Resolved at 25 Sep 2026, 13:10 UTC, 1 hour after it opened.",
                "Was: Fastploy has not heard from this Server since 25 Sep 2026, 11:50 UTC.",
                "Compute: Production",
            ].join("\n"),
            app: null,
            project: null,
            environment: null,
            compute: { id: "compute-1", name: "Production" },
            alert: { url: null, technicalDetails: null, resolvedAt: "2026-09-25T13:10:00.000Z" },
        });
    });
});
