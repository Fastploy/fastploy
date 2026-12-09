import { restartNoticeEmail } from "./restart-notice.utils";

const notice = {
    organizationName: "Northwind",
    computeName: "Production",
    serverName: "test-bed-1",
    windowStart: new Date("2026-09-27T07:00:00Z"),
    timeZone: "America/New_York",
    url: "https://app.fastploy.com/compute/c1?tabName=updates",
};

it("announces when the only Server restarts and what happens to its Apps", () => {
    const email = restartNoticeEmail(notice);
    expect(email.subject).toBe("Planned restart: test-bed-1 (Production)");
    expect(email.text).toContain(
        "Fastploy restarts test-bed-1 on 27 Sep 2026, 07:00 UTC (restart window in America/New_York) to finish installing updates.",
    );
    expect(email.text).toContain("It is the only Server of Production, so its Apps are unavailable for a few minutes.");
    expect(email.text).toContain(`Open in Fastploy: ${notice.url}`);
    expect(email.html).toContain(
        `<a href="${notice.url.replace("?", "?").replace("&", "&amp;")}">Open in Fastploy</a>`,
    );
    expect(email.html).toContain("You receive this email as an owner or admin of Northwind.");
});

it("keeps names out of the header and the link out when Fastploy has no public URL", () => {
    const email = restartNoticeEmail({ ...notice, serverName: "evil\r\nBcc: x@example.com", url: undefined });
    expect(email.subject).toBe("Planned restart: evil Bcc: x@example.com (Production)");
    expect(email.text).not.toContain("Open in Fastploy");
    expect(email.html).not.toContain("<a ");
    expect(restartNoticeEmail({ ...notice, computeName: "<b>x</b>" }).html).toContain("&lt;b&gt;x&lt;/b&gt;");
});
