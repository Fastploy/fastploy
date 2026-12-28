import { createElement } from "react";
import { InvitationEmail } from "./invitation-email";
import { renderEmail } from "./render-email";

it("says which Organization invites, where to accept, and that the invitation works for 48 hours", async () => {
    const url = "https://fastploy.example/accept-invitation/inv-1";
    const { html, text } = await renderEmail(
        "Join Northwind",
        createElement(InvitationEmail, { organizationName: "Northwind", url }),
    );
    expect(html).toContain(url);
    expect(text).toContain("You were invited to join Northwind on Fastploy.");
    expect(text).toContain("This invitation works for 48 hours.");
});
