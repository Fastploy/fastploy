import * as acme from "acme-client";

type AcmeAccountAccess = { directoryUrl: string; accountKey: string; accountUrl: string | null; email?: string };

/** One DNS challenge of an order: the name it validates (a wildcard's base name) and the TXT value to publish. */
export type DnsChallenge = { name: string; value: string };

export type AcmeOrder = {
    names: string[];
    /** Publishes a challenge and returns once it can be validated; a rejection fails the order. */
    answer(challenge: DnsChallenge): Promise<void>;
    withdraw(challenge: DnsChallenge): Promise<void>;
};

/** ACME (RFC 8555) with DNS challenges only, for a P-256 key; the caller answers them through its delegation. */
const acmeAdapter = {
    async createAccountKey(): Promise<string> {
        return (await acme.crypto.createPrivateEcdsaKey()).toString();
    },

    async order(account: AcmeAccountAccess, order: AcmeOrder) {
        const client = new acme.Client({
            directoryUrl: account.directoryUrl,
            accountKey: account.accountKey,
            ...(account.accountUrl ? { accountUrl: account.accountUrl } : {}),
        });
        const [key, csr] = await acme.crypto.createCsr({ altNames: order.names });
        const challenge = (authz: { identifier: { value: string } }, value: string): DnsChallenge => ({
            name: authz.identifier.value,
            value,
        });
        const chain = await client.auto({
            csr,
            termsOfServiceAgreed: true,
            ...(account.email ? { email: account.email } : {}),
            challengePriority: ["dns-01"],
            // The caller checks the authoritative nameservers itself before it returns from answer.
            skipChallengeVerification: true,
            challengeCreateFn: (authz, _challenge, value) => order.answer(challenge(authz, value)),
            challengeRemoveFn: (authz, _challenge, value) => order.withdraw(challenge(authz, value)),
        });
        return { chain, key: key.toString(), accountUrl: client.getAccountUrl() };
    },
};

export default acmeAdapter;
