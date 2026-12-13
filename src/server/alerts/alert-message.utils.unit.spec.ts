vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn() } }));

import { alertEmail, alertWebhookMessage } from "./alert-message.utils";

const alert = {
    id: "alert-1",
    kind: "SERVER_OFFLINE" as const,
    subjectName: "Server node-1 on Compute Production",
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
    it("names the problem and where it is, links to its page and says how to stop the emails", async () => {
        const email = await alertEmail(alert, "OPENED", "https://fastploy.example");
        expect(email.subject).toBe("Server offline: Server node-1 on Compute Production");
        for (const line of [
            "Server offline: Server node-1 on Compute Production",
            alert.detail,
            "Compute: Production\nOrganization: Acme\nOpened: 25 Sep 2026, 11:55 UTC",
            "Open in Fastploy https://fastploy.example/compute/compute-1",
            "You receive this email as an owner or admin of Acme. Turn Alert emails off in Settings > Notifications.",
            "https://fastploy.example/settings/notifications",
        ])
            expect(email.text).toContain(line);
        expect(email.html).toContain('href="https://fastploy.example/compute/compute-1"');
        expect(email.html).toContain('href="https://fastploy.example/settings/notifications"');
    });

    it("names the App, Project, Environment and Compute, and sets the technical lines apart", async () => {
        const email = await alertEmail(volumeAlert, "OPENED", undefined);
        expect(email.text).toContain(
            "Every copy of this Volume failed, so its App can't use it. Restore it from a Backup.",
        );
        expect(email.text).toContain("Technical details\n\nrobustness: faulted\nstate: <attached>");
        expect(email.text).toContain(
            "App: PostgreSQL\nProject: Shop\nEnvironment: Staging\nCompute: internal-compute\nOrganization: Acme",
        );
        expect(email.html).toMatch(/<pre[^>]*>robustness: faulted\nstate: &lt;attached&gt;<\/pre>/);
    });

    it("says when a resolved Alert resolved, how long it was open and what was wrong, without the fix", async () => {
        const email = await alertEmail({ ...volumeAlert, resolvedAt }, "RESOLVED", "https://fastploy.example");
        expect(email.subject).toBe("Resolved: Volume at risk: /var/lib/fp-postgres of PostgreSQL");
        expect(email.text).toContain("Resolved at 25 Sep 2026, 13:10 UTC, 1 hour after it opened.");
        expect(email.text).toContain("Was: Every copy of this Volume failed, so its App can't use it.");
        expect(email.text).not.toContain("Restore it from a Backup");
        expect(email.text).not.toContain("Technical details");
    });

    it("leaves out an empty detail", async () => {
        const opened = await alertEmail({ ...alert, detail: "" }, "OPENED", undefined);
        expect(opened.text).toContain("Server offline: Server node-1 on Compute Production\n\nCompute: Production");
        const resolved = await alertEmail({ ...alert, detail: "", resolvedAt }, "RESOLVED", undefined);
        expect(resolved.text).not.toContain("Was:");
    });

    it("escapes names in HTML, keeps the subject on one line, and leaves links out without PUBLIC_URL", async () => {
        const hostile = { ...alert, subjectName: "<img src=x>\r\nBcc: victim@example.com", organizationName: "A&B" };
        const email = await alertEmail(hostile, "OPENED", undefined);
        expect(email.subject).toBe("Server offline: <img src=x> Bcc: victim@example.com");
        expect(email.html).toContain("&lt;img src=x&gt;");
        expect(email.html).not.toContain("<img");
        expect(email.html).toContain("A&amp;B");
        expect(email.html).not.toContain("<a ");
        expect(email.text).not.toContain("Open in Fastploy");
        expect(email.text.trimEnd().endsWith("Turn Alert emails off in Settings > Notifications.")).toBe(true);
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
                "Resolved: Server offline: Server node-1 on Compute Production",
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
