# Accounts: registration, email ownership, profile and password reset

An invitation carries the group the inviting admin chose (`invitation.userGroupId`, a Better Auth additional field). Accepting it puts the new member in that group through the organization plugin's `afterAcceptInvitation` hook; if that group was deleted in the meantime, they join the built-in Member group. `src/__tests__/integration/server/auth/invitation-group.integration.spec.ts` covers it.

Production requires verified email before password sign-in and Organization invitation acceptance, and refuses to start without `FP_SMTP_URL` and `FP_EMAIL_FROM` (`src/server/config/platform-config.ts`). In development, email delivery follows `FP_SMTP_URL`: without an SMTP server there is nothing to send with, so delivery and the checks that depend on it are off, and registration signs the new user in at once. Seeded development users remain verified through the existing development setup.

Fastploy's registration route (`POST /api/app/auth/register`, at most five sign-ups a minute from one address) creates the credential account and personal Organization together, or only the account for someone with a pending invitation who names no company; when no verification is required, the form then signs the new account in through Better Auth. Better Auth's stock email sign-up is disabled (`disableSignUp`) so a client cannot create an account through a separate provisioning path.

## Configure delivery

Set `PUBLIC_URL` to the public Fastploy URL, `FP_SMTP_URL` to the SMTP server, and `FP_EMAIL_FROM` to a sender the server accepts. `FP_SMTP_URL` is a [Nodemailer connection URL](https://nodemailer.com/smtp/), so any SMTP provider works: `smtps://user:pass@smtp.example.com:465` for implicit TLS, or `smtp://user:pass@smtp.example.com:587` to upgrade with STARTTLS. A `smtp://` server must offer STARTTLS, so credentials are never sent unencrypted; only a relay on `localhost`, `127.0.0.1` or `::1` may skip it. Percent-encode reserved characters in the user name or password. Production reads it from `FP_SMTP_URL_FILE` (mounted at `/run/secrets/smtp-url`), because the URL carries the credentials.

A URL with any scheme other than `smtp://` or `smtps://` stops startup with an error that names the setting without repeating its value. Verification, invitation and password messages go through the same Nodemailer SMTP delivery, which waits at most ten seconds for DNS, the connection, the server greeting and each reply. An SMTP server without `FP_EMAIL_FROM` is reported rather than sent. A failed send is logged with the Nodemailer error code, SMTP response code and command only; links, tokens and the server's reply text are never logged.

## Registration and verification

The sign-up form asks for the person's name, the email, the password twice, and an optional company name. The name is what the team sees, and Account and security changes it. The company name becomes the new Organization's name; without one, the Organization is named after the email's local part (`dev's Organization`), and someone with a pending invitation gets no Organization of their own. Owners and admins rename it later in **Settings > General**, which the Organization menu in the sidebar also links to.

### Password policy

Passwords need at least 12 characters after trimming, and Fastploy refuses any password listed in [Have I Been Pwned](https://haveibeenpwned.com/Passwords), which covers common passwords such as `passwordpassword`. Only the first five characters of the password's SHA-1 hash leave the server (the k-anonymity range API, with padding). Registration checks through `password-policy.utils.ts`; password changes and resets through Better Auth's `haveIBeenPwned` plugin. If the service cannot be reached, the password is refused rather than accepted unchecked. Better Auth spends a reset link before it hashes the new password, so the reset form screens the password first through `POST /api/app/auth/password-screen` and only then uses the link. The forms state the rule under the password field.

### An address that already has an account

Signing up with a taken address gets the same answer as a new account, and the address receives an email pointing to sign-in and Forgot password. The form therefore reveals no accounts, and both answers send one email, so they take about as long. Where email verification is off (development without SMTP), there is no email to hide behind and the form says the account exists.

Registration checks delivery configuration before creating an account. After creation it sends a verification link, valid for one hour, and the form says which address it went to, with **Send another link** (Better Auth's `/send-verification-email`, at most three a minute) and the way back to sign-in. The user verifies the email and then signs in; email verification does not automatically establish a session. Signing in with the correct password while email remains unverified sends another verification link: Better Auth refuses the sign-in with `EMAIL_NOT_VERIFIED` (its own `sendOnSignIn` is off, since its link would drop the callback), and the form sends the link with the callback it continues to.

Every verification link, from sign-up, Send another link, a sign-in before verifying or an email change, lands on sign-in (`/auth?verified=1`, keeping the `callbackURL` it was sent with, such as an invitation): `landOnSignIn` in `src/server/auth/verification-link.utils.ts` rewrites the link Better Auth builds. Sign-in then says the email is verified, or, when Better Auth adds `error` because the link expired or is not valid, how to get a new one. The same link and page serve the new address of an email change, so their words fit both.

A provider failure after account creation leaves an unverified account. The UI says the account exists and the email could not be sent, and directs the user to try signing in to request another message. It does not claim delivery succeeded or ask the user to create the account again. Production cannot run without delivery configuration, since the control plane does not start without it.

## Name and email

**Settings > Account and security** holds the person's name and email. Sign-up asks for the name; an account made without one, such as the development account, starts with the first part of its email. The sidebar shows the name above the email, and a change refreshes team lists in every Organization the person belongs to.

Changing the email needs email delivery; without it, the page says so and offers no form. With it, the change takes two confirmations, so neither a stolen session nor a typo can move the account:

1. The person enters the new address. Fastploy emails an approval link to the **current** address; nothing changes yet.
2. Opening that link emails a verification link to the new address.
3. Opening the second link changes the email and marks it verified.

An address another account already uses is answered exactly like a free one, so the form reveals no accounts. Better Auth runs steps 2 and 3 in its own route; a database hook refreshes the cached team lists when the email changes.

## Password reset

"Forgot password?" on the sign-in form opens `/auth/forgot-password`. The user enters an email and always sees the same answer: if an account uses the email, a reset link is on its way. The response and its status do not depend on whether the account exists or whether delivery worked, and the answer never waits for the email: delivery runs in the background. Without an SMTP server the page says that reset links cannot be sent, which reveals nothing about any account.

The link is `PUBLIC_URL/auth/reset-password#token=…`, built from `PUBLIC_URL` rather than the request's host, so a forged `Host` header cannot redirect it. The token sits in the fragment, so it never reaches server logs or a `Referer` header, and the page removes it from the address bar once read. Better Auth stores only the SHA-256 hash of the token in the `verification` table (`verification.storeIdentifier: "hashed"`, which covers every one-time token it keeps there), so a copy of the database cannot use it; it works once and expires after one hour.

`/auth/reset-password` asks for the new password twice and applies the registration policy (at least 12 characters after trimming, at most Better Auth's 128). An expired, used or unknown link shows "This reset link has expired or was already used." with a link to request a new one. A successful reset:

- replaces the password and signs out every session (`revokeSessionsOnPasswordReset`);
- voids every other reset link still outstanding for the account, and forgets the browsers trusted to skip two-factor authentication: both are `verification` rows whose value is the user ID;
- marks an unverified email as verified, because only the inbox owner could open the link, so an account whose verification email was lost can recover through a reset;
- emails a notice that the password changed, in the background, so a slow SMTP server never delays the reset;
- keeps two-factor authentication on: signing in with the new password still asks for the code.

A reset does not revoke REST API keys, which authenticate independently of the password; delete them in Settings, Account and security, if the account was compromised.

## Invitations

An invitation works for 48 hours (`invitationExpiresIn` in `src/server/auth/better-auth.ts`), which its email says. The invited person accepts or declines it; a declined one leaves the Team page.

## Two-factor authentication

Setting up an authenticator shows ten backup codes. The second step of signing in takes a code from the authenticator or, with **Use a backup code**, one of these, which then stops working.

**Replace authenticator** in **Settings**, **Account and security** checks the password and turns two-factor authentication off, since Better Auth starts a setup only while it is off. The old authenticator and its backup codes stop working then. Entering a code from the new authenticator turns it on again; until then the settings show Off, and signing in needs only the password.

## REST API keys

A key belongs to one user and one Organization and never does more than its user can. It can also do less: its role is `FULL` (everything the user can), `DEPLOY` (read, deploy, apply `fastploy.yaml` and set variables) or `READ`, and it can be limited to some Projects. Authorization also enforces a limit to some Environments (`environmentIds`, which also limits the key to their Projects), but neither Settings nor the CLI login sets one yet. Every REST route checks the key's scope next to the user's permissions; changes to the whole Organization, such as creating a Project, need a `FULL` key without limits. A key records when it was last used, to the hour, and the User-Agent of that request (`lastUserAgent`, at most 200 characters), which names the CLI and the coding agent or CI that ran it; another client using the key updates it at once. A key made by a CLI login (`source` `CLI`) expires 90 days after it is made; a use once fewer than 60 days remain moves the expiry to 90 days after that use, so an unused key lapses 60 to 90 days after its last use. Settings, Account and security, lists every key with its role, reach, last use and that User-Agent.

## Operator password reset

Platform owners and operators can press "Send password reset" on `/operator/users/<id>`. Like every operator action it needs fresh two-factor verification and an audit reason, and it records `user.password_reset.send` in the platform audit log before the email is queued. It sends the same link as the self-service flow, so an operator never chooses, sees or sets a password. It refuses the operator's own account (use "Forgot password?") and refuses while email delivery is off. Delivery runs in the background; a failure appears only in the server log.

## Rate limits

Better Auth rate-limits by client IP, read from the headers `clientAddressHeaders()` trusts
(`src/server/utils/client-address.utils.ts`): in production only `cf-connecting-ip`, which Cloudflare sets in front of
the control plane and a client cannot; elsewhere also `x-real-ip` from a local proxy:

| Endpoint | Limit |
| --- | --- |
| `/sign-in/email` | 5 per minute |
| `/send-verification-email` | 3 per minute |
| `/request-password-reset` | 3 per minute |
| `/reset-password` | 5 per minute |
| `/change-email` | 3 per minute |
| Each `/two-factor/*` route, such as checking a code or a backup code | 3 per 10 seconds |
| Other `/sign-in*` and `/sign-up*` routes, and `/change-password` | 3 per 10 seconds |
| Anything else | 100 per minute |

The dashboard changes an email or password through its own routes, limited for each person: 3 email changes and 5 password changes a minute (`src/shared/contracts/app/account.ts`).

Beside the limit per address, one sign-in allows 5 wrong codes, and 10 wrong codes in a row lock the account's second step for 15 minutes, whether they are authenticator or backup codes.

Better Auth keeps these counters in the memory of each Fastploy process: a restart resets them, and running several processes multiplies the effective limit. Registration has its own limit of 5 per minute, counted in PostgreSQL, so every process shares it. The limits are per address, so they do not stop many addresses from sending reset emails to one inbox; each email only offers a link, and the password stays unchanged until the inbox owner uses it.

## Response headers

The API host (`SECURITY_HEADERS` in `src/api/host/server.ts`) sends, on every response: `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` with `Content-Security-Policy: frame-ancestors 'none'` (Fastploy never frames its own pages), and `Referrer-Policy: strict-origin-when-cross-origin`. Browsers ignore HSTS over plain HTTP, so local development is unaffected.

## Tests

`src/server/auth/better-auth.unit.spec.ts` runs the real Better Auth handlers against its memory adapter with Nodemailer mocked (no email is sent). It covers: stock signup cannot create a User; production refuses an unverified password sign-in; a verification URL marks the account verified; a verified email changes only after the current inbox approves and the new inbox verifies; an unverified session cannot accept an invitation until verified.

`src/__tests__/integration/server/auth/password-reset.integration.spec.ts` runs the real Better Auth handlers against PostgreSQL with Nodemailer mocked. It covers: a breached new password refused while the old one keeps working, request, emailed token, reset, old sessions revoked, old password rejected and new password accepted; an unknown email and a failed delivery answered exactly like a known one; expired and used links rejected; other outstanding links voided; two-factor still required; an unverified account verified by the reset; the request rate limit; and the operator reset with its audit event.

Unit tests cover configuration failures, an invalid SMTP URL, the transport options and messages sent, SMTP errors, email normalization, delivery staying off without an SMTP server, message escaping, the registration, sign-in, forgot-password and reset forms, and the operator action and button.

```sh
yarn vitest run src/server/auth src/web/pages/auth src/web/pages/operator src/server/platform/platform-operator.service.unit.spec.ts src/server/platform/email.service.unit.spec.ts
yarn vitest run --project integration src/__tests__/integration/server/auth
```

Sender-domain approval, inbox delivery, spam placement and the browser journeys remain deployment checks.
