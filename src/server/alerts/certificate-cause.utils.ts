import { dateFormat } from "@/shared/format/date";

// Alert details and emails are stored or sent once, for readers in any zone: their times stay in UTC.
const { formatDate, formatDateTime } = dateFormat("UTC");

export type CertificateAlertSubject = {
    name: string;
    /** Fastploy owns its records, so the Organization has nothing to change. */
    builtIn: boolean;
    challengeTarget?: string;
};

const NOTHING_TO_CHANGE = "You have nothing to change.";

/**
 * First match wins. The rate limit comes first because a stale challenge can sit next to it. Only causes the
 * Organization cannot fix apply to a built-in domain.
 */
const CAUSES: {
    matches: RegExp;
    customerFix: boolean;
    explain: (name: string, error: string, target?: string) => string;
}[] = [
    {
        matches: /rateLimited|too many (certificates|failed authorizations|new orders)/i,
        customerFix: false,
        explain: (name, error) => {
            const retry = retryAfter(error);
            return `Let's Encrypt's limit for ${name} was reached; Fastploy retries ${retry ? `after ${formatDateTime(retry)}` : "once it resets"}.`;
        },
    },
    {
        matches: /Cloudflare DNS request failed/i,
        customerFix: false,
        explain: (name) => `Fastploy couldn't publish the challenge record for ${name} and is retrying.`,
    },
    {
        matches: /error:caa|CAA record for \S+ prevents issuance/i,
        customerFix: true,
        explain: (name, error) =>
            `A CAA record on ${/CAA record for (\S+) prevents/i.exec(error)?.[1] ?? name} doesn't allow Let's Encrypt. Allow letsencrypt.org in it, or remove it.`,
    },
    {
        matches: /No TXT record found|Incorrect TXT record|not yet propagated|NXDOMAIN looking up TXT|unauthorized/i,
        customerFix: true,
        explain: (name, _error, target) =>
            `The _acme-challenge record for ${name} doesn't point to Fastploy. ${target ? `Add CNAME _acme-challenge.${name} → ${target} (shown on Domains).` : `Add the CNAME for _acme-challenge.${name} shown on Domains.`}`,
    },
    {
        matches: /DNS problem|SERVFAIL|NXDOMAIN|query timed out|no such host/i,
        customerFix: true,
        explain: (name) =>
            `Let's Encrypt couldn't look up the DNS of ${name}. Check that its nameservers answer at your DNS provider.`,
    },
];

function retryAfter(error: string): Date | undefined {
    const at = /retry after (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/i.exec(error);
    return at ? new Date(`${at[1]}T${at[2]}Z`) : undefined;
}

function knownCause(error: string | null, subject: CertificateAlertSubject): string | undefined {
    if (!error) return undefined;
    const cause = CAUSES.find(({ matches, customerFix }) => matches.test(error) && !(subject.builtIn && customerFix));
    if (!cause) return undefined;
    const sentence = cause.explain(subject.name, error, subject.challengeTarget);
    return cause.customerFix ? sentence : `${sentence} ${NOTHING_TO_CHANGE}`;
}

function unknownCause(error: string | null, subject: CertificateAlertSubject) {
    if (subject.builtIn) return `Fastploy is retrying. ${NOTHING_TO_CHANGE}`;
    return error ? "Let's Encrypt refused it; Fastploy is retrying." : "Fastploy is retrying.";
}

/**
 * What Let's Encrypt itself answered, without the layers of the system that asked it: "Let's Encrypt: During
 * secondary validation: Incorrect TXT record … found at _acme-challenge.example.com". Undefined when the error
 * holds no answer from Let's Encrypt.
 */
function letsEncryptAnswer(error: string | null) {
    const answer =
        /urn:ietf:params:acme:error:\w+:\s*([^\n]+)/.exec(error ?? "")?.[1] ??
        /(DNS problem: [^\n]+|No TXT record found [^\n]+)/.exec(error ?? "")?.[1];
    return answer ? `Let's Encrypt: ${answer.trim()}` : undefined;
}

/** The plain sentence first; Let's Encrypt's own answer follows, which the UI folds under "Technical details". */
function withTechnicalDetails(sentence: string, error: string | null) {
    const answer = letsEncryptAnswer(error);
    return answer ? `${sentence}\n${answer}` : sentence;
}

export function certificateFailedDetail(error: string | null, subject: CertificateAlertSubject): string {
    const sentence =
        knownCause(error, subject) ??
        `Couldn't get the HTTPS certificate for ${subject.name}. ${unknownCause(error, subject)}`;
    return withTechnicalDetails(sentence, error);
}

export function certificateExpiringDetail(
    error: string | null,
    expiresAt: Date | null,
    subject: CertificateAlertSubject,
): string {
    const cause = knownCause(error, subject) ?? unknownCause(error, subject);
    return withTechnicalDetails(
        `The HTTPS certificate for ${subject.name} expires on ${formatDate(expiresAt)} and hasn't renewed. ${cause}`,
        error,
    );
}
