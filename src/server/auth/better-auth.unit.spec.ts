import { createHash } from "node:crypto";
import { hashPassword } from "better-auth/crypto";

const store = vi.hoisted(() => ({
    data: {} as Record<string, Record<string, unknown>[]>,
    emails: [] as Array<{ to: string; text: string }>,
}));
const publishMemberChanges = vi.hoisted(() => vi.fn());
const deleteVerifications = vi.hoisted(() => vi.fn());
type Row = Record<string, unknown>;
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { verification: { deleteMany: deleteVerifications } } },
}));
vi.mock("@/server/auth/user.service", () => ({ default: { publishMemberChanges } }));
vi.mock("nodemailer", () => ({
    default: {
        createTransport: () => ({
            sendMail: async (message: { to: string; text: string }) => store.emails.push(message),
        }),
    },
}));
vi.mock("better-auth/adapters/prisma", async () => {
    const { memoryAdapter } = await import("better-auth/adapters/memory");
    return { prismaAdapter: () => memoryAdapter(store.data) };
});

let auth: typeof import("@/server/auth/better-auth").auth;
const base = "https://fastploy.example.com";
const password = "long-test-password-12345";
let requests = 0;
async function post(path: string, body: unknown, cookie?: string) {
    // Each request from its own address, as Cloudflare names it in production, so the sign-in rate limit never answers.
    const ip = `198.51.100.${++requests}`;
    return auth.handler(
        new Request(`${base}/api/auth/${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                origin: base,
                "cf-connecting-ip": ip,
                ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify(body),
        }),
    );
}
function linkIn(to: string) {
    const url = store.emails.findLast((message) => message.to === to)?.text.match(/https:\/\/\S+/)?.[0];
    if (!url) throw new Error(`No link emailed to ${to}`);
    return url;
}
async function signIn(email: string) {
    const signedIn = await post("sign-in/email", { email, password });
    const cookie = signedIn.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Test session cookie missing");
    return cookie;
}
async function seed(email: string, emailVerified = false) {
    const context = await auth.$context;
    const user = await context.internalAdapter.createUser(
        { email, name: email, emailVerified },
        { method: "email-password" },
    );
    await context.internalAdapter.createAccount({
        userId: user.id,
        accountId: user.id,
        providerId: "credential",
        password: await hashPassword(password),
    });
    return user;
}

beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PUBLIC_URL", base);
    vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
    vi.stubEnv("FP_SMTP_URL", "smtp://smtp.example.com:587");
    vi.stubEnv("FP_EMAIL_FROM", "Fastploy <verify@example.com>");
    ({ auth } = await import("@/server/auth/better-auth"));
});
afterAll(() => vi.unstubAllEnvs());

describe("Production email ownership through real Better Auth handlers", () => {
    it("does not permit stock signup to bypass Organization provisioning", async () => {
        const response = await post("sign-up/email", { email: "stock@example.com", password, name: "Stock" });
        expect(response.status).toBe(400);
        expect(store.data.user?.some((user) => user.email === "stock@example.com")).toBeFalsy();
    });
    it("requires email ownership even with delivery disabled in production, then permits sign-in after verification", async () => {
        await seed("owner@example.com");
        const rejected = await post("sign-in/email", { email: "owner@example.com", password });
        expect(rejected.status).toBe(403);
        expect(await rejected.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });
        expect(rejected.headers.get("set-cookie")).toBeNull();
        // The sign-in form asks for the link itself, with where it continues to (login-form.tsx `refusal`).
        expect(store.emails.some((message) => message.to === "owner@example.com")).toBe(false);
        const sent = await post("send-verification-email", {
            email: "owner@example.com",
            callbackURL: "/accept-invitation?id=inv-1",
        });
        expect(sent.status).toBe(200);
        const verified = await auth.handler(new Request(linkIn("owner@example.com")));
        expect(verified.status).toBe(302);
        expect(verified.headers.get("location")).toBe("/auth?verified=1&callbackURL=%2Faccept-invitation%3Fid%3Dinv-1");
        const signedIn = await post("sign-in/email", { email: "owner@example.com", password });
        expect(signedIn.status).toBe(200);
        expect(signedIn.headers.get("set-cookie")).toContain("session_token");
    });
    it("changes a verified email only after the current inbox approves and the new inbox verifies", async () => {
        const user = await seed("before@example.com", true);
        const cookie = await signIn(user.email);
        const requested = await post("change-email", { newEmail: "after@example.com" }, cookie);
        expect(requested.status).toBe(200);
        expect(store.emails.some((message) => message.to === "after@example.com")).toBe(false);
        const approval = store.emails.findLast((message) => message.to === "before@example.com");
        expect(approval?.text).toContain("after@example.com");

        await auth.handler(new Request(linkIn("before@example.com"), { headers: { cookie } }));
        expect(store.data.user.find(({ id }) => id === user.id)?.email).toBe("before@example.com");
        await auth.handler(new Request(linkIn("after@example.com"), { headers: { cookie } }));
        expect(store.data.user.find(({ id }) => id === user.id)?.email).toBe("after@example.com");
        expect(publishMemberChanges).toHaveBeenCalledWith(user.id);
    });
    it("rejects accepting an invitation from an unverified existing session", async () => {
        const user = await seed("invited@example.com", true);
        const cookie = await signIn(user.email);
        const context = await auth.$context;
        await context.internalAdapter.updateUser(user.id, { emailVerified: false });
        store.data.organization = [
            { id: "organization-1", name: "Organization", slug: "organization-1", createdAt: new Date() },
        ];
        store.data.member = [];
        store.data.invitation = [
            {
                id: "invitation-1",
                organizationId: "organization-1",
                email: user.email,
                role: "member",
                status: "pending",
                expiresAt: new Date(Date.now() + 60_000),
                inviterId: "inviter-1",
            },
        ];
        const response = await post("organization/accept-invitation", { invitationId: "invitation-1" }, cookie);
        expect(response.status).toBe(403);
        expect(store.data.invitation[0].status).toBe("pending");
        expect(store.data.member).toHaveLength(0);
        await context.internalAdapter.updateUser(user.id, { emailVerified: true });
        const accepted = await post("organization/accept-invitation", { invitationId: "invitation-1" }, cookie);
        expect(accepted.status).toBe(200);
        expect(store.data.member).toHaveLength(1);
    });
});

describe("Organization administration through real Better Auth handlers", () => {
    function organization(id: string, members: Row[]) {
        store.data.organization = [{ id, name: id, slug: id, createdAt: new Date() }];
        store.data.member = members.map((member, index) => ({
            id: `member-${index}`,
            organizationId: id,
            createdAt: new Date(),
            ...member,
        }));
        store.data.invitation = [];
    }

    it("stores a reset link only as a hash and voids the user's other links and trusted devices once one is used", async () => {
        // Have I Been Pwned's range API, answering that no password has leaked.
        vi.stubGlobal("fetch", async () => new Response("0000000000000000000000000000000000A:0"));
        const user = await seed("reset@example.com", true);

        expect((await post("request-password-reset", { email: user.email })).status).toBe(200);
        const text = await vi.waitFor(() => {
            const sent = store.emails.findLast((message) => message.to === user.email)?.text;
            if (!sent?.includes("#token=")) throw new Error("reset email not sent yet");
            return sent;
        });
        const token = decodeURIComponent(text.match(/#token=(\S+)/)?.[1] ?? "");
        const stored = store.data.verification.filter((row) => row.value === user.id);
        expect(stored.map((row) => row.identifier)).toEqual([
            createHash("sha256").update(`reset-password:${token}`).digest("base64url"),
        ]);
        expect(JSON.stringify(store.data.verification)).not.toContain(token);

        const reset = await post("reset-password", { token, newPassword: "another-long-password-6789" });
        expect(reset.status).toBe(200);
        expect(deleteVerifications).toHaveBeenCalledExactlyOnceWith({ where: { value: user.id } });
        vi.unstubAllGlobals();
    });

    it("refuses the stock Organization deletion, so the records of what runs stay for Fastploy to tear down", async () => {
        const owner = await seed("deleting-owner@example.com", true);
        organization("acme", [{ userId: owner.id, role: "owner" }]);

        const response = await post("organization/delete", { organizationId: "acme" }, await signIn(owner.email));

        expect(response.status).toBe(404);
        expect(store.data.organization).toHaveLength(1);
        expect(store.data.member).toHaveLength(1);
    });

    it("lets a member invite exactly while their role is admin", async () => {
        const owner = await seed("group-owner@example.com", true);
        const teammate = await seed("teammate@example.com", true);
        organization("globex", [
            { userId: owner.id, role: "owner" },
            { userId: teammate.id, role: "member" },
        ]);
        const cookie = await signIn(teammate.email);
        const invite = (email: string) =>
            post("organization/invite-member", { email, role: "member", organizationId: "globex" }, cookie);
        const setRole = (role: string) =>
            Object.assign(store.data.member.find(({ userId }) => userId === teammate.id) ?? {}, { role });

        expect((await invite("first@example.com")).status).toBe(403);
        setRole("admin");
        expect((await invite("second@example.com")).status).toBe(200);
        setRole("member");
        expect((await invite("third@example.com")).status).toBe(403);
        expect(store.data.invitation.map(({ email }) => email)).toEqual(["second@example.com"]);
    });

    it("emails an invitation with an absolute link", async () => {
        const owner = await seed("linking-owner@example.com", true);
        organization("initech", [{ userId: owner.id, role: "owner" }]);
        const invited = await post(
            "organization/invite-member",
            { email: "invitee@example.com", role: "member", organizationId: "initech" },
            await signIn(owner.email),
        );
        expect(invited.status).toBe(200);
        const id = store.data.invitation.find(({ email }) => email === "invitee@example.com")?.id;
        if (typeof id !== "string") throw new Error("The invitation was not stored.");
        await vi.waitFor(() => expect(linkIn("invitee@example.com")).toBe(`${base}/accept-invitation?id=${id}`));
    });
});
