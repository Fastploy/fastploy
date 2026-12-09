import { certificateExpiringDetail, certificateFailedDetail } from "./certificate-cause.utils";

const domain = { name: "example.com", builtIn: false, challengeTarget: "l1.acme.fastploy.app" };
const builtIn = { name: "*.acme.fastploy.app", builtIn: true };
const failed = "The order for example.com failed:";

describe("certificateFailedDetail", () => {
    it.each([
        [
            "No TXT record found at _acme-challenge.example.com",
            "The _acme-challenge record for example.com doesn't point to Fastploy. Add CNAME _acme-challenge.example.com → l1.acme.fastploy.app (shown on Domains).",
        ],
        [
            'Waiting for DNS-01 challenge propagation: DNS record for "example.com" not yet propagated',
            "The _acme-challenge record for example.com doesn't point to Fastploy. Add CNAME _acme-challenge.example.com → l1.acme.fastploy.app (shown on Domains).",
        ],
        [
            "Error accepting authorization: acme: authorization error for example.com: 403 urn:ietf:params:acme:error:caa: CAA record for shop.example.com prevents issuance",
            "A CAA record on shop.example.com doesn't allow Let's Encrypt. Allow letsencrypt.org in it, or remove it.",
        ],
        [
            "DNS problem: SERVFAIL looking up CAA for example.com - the domain's nameservers may be malfunctioning",
            "Let's Encrypt couldn't look up the DNS of example.com. Check that its nameservers answer at your DNS provider.",
        ],
        [
            "Cloudflare DNS request failed with HTTP 503.",
            "Fastploy couldn't publish the challenge record for example.com and is retrying. You have nothing to change.",
        ],
        [
            `${failed}\nFailed to create Order: 429 urn:ietf:params:acme:error:rateLimited: too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s, retry after 2026-10-15 10:30:00 UTC: see https://letsencrypt.org/docs/rate-limits/`,
            "Let's Encrypt's limit for example.com was reached; Fastploy retries after 15 Oct 2026, 10:30 UTC. You have nothing to change.",
        ],
        [
            "urn:ietf:params:acme:error:rateLimited: too many failed authorizations recently",
            "Let's Encrypt's limit for example.com was reached; Fastploy retries once it resets. You have nothing to change.",
        ],
        [failed, "Couldn't get the HTTPS certificate for example.com. Let's Encrypt refused it; Fastploy is retrying."],
    ])("names the cause of %s, with only Let's Encrypt's own answer below", (error, sentence) => {
        const answer =
            /urn:ietf:params:acme:error:\w+:\s*([^\n]+)/.exec(error)?.[1] ??
            /(DNS problem: .+|No TXT record found .+)/.exec(error)?.[1];
        expect(certificateFailedDetail(error, domain)).toBe(
            answer ? `${sentence}\nLet's Encrypt: ${answer}` : sentence,
        );
    });

    it("points to Domains when the challenge target is unknown", () => {
        expect(
            certificateFailedDetail("No TXT record found", { name: "a.b.example.com", builtIn: false }).split("\n")[0],
        ).toBe(
            "The _acme-challenge record for a.b.example.com doesn't point to Fastploy. Add the CNAME for _acme-challenge.a.b.example.com shown on Domains.",
        );
    });

    it("tells a built-in domain's owners they have nothing to change, whatever the records say", () => {
        expect(certificateFailedDetail("No TXT record found", builtIn)).toBe(
            "Couldn't get the HTTPS certificate for *.acme.fastploy.app. Fastploy is retrying. You have nothing to change.",
        );
        expect(certificateFailedDetail("429 rateLimited", builtIn).split("\n")[0]).toBe(
            "Let's Encrypt's limit for *.acme.fastploy.app was reached; Fastploy retries once it resets. You have nothing to change.",
        );
    });

    it("says Fastploy is retrying when no reason was given", () => {
        expect(certificateFailedDetail(null, domain)).toBe(
            "Couldn't get the HTTPS certificate for example.com. Fastploy is retrying.",
        );
    });
});

describe("certificateExpiringDetail", () => {
    const expiresAt = new Date("2026-10-20T00:00:00Z");

    it("says when it expires and why it has not renewed", () => {
        expect(certificateExpiringDetail("CAA record for example.com prevents issuance", expiresAt, domain)).toBe(
            "The HTTPS certificate for example.com expires on 20 Oct 2026 and hasn't renewed. A CAA record on example.com doesn't allow Let's Encrypt. Allow letsencrypt.org in it, or remove it.",
        );
        expect(certificateExpiringDetail(null, expiresAt, builtIn)).toBe(
            "The HTTPS certificate for *.acme.fastploy.app expires on 20 Oct 2026 and hasn't renewed. Fastploy is retrying. You have nothing to change.",
        );
    });
});
