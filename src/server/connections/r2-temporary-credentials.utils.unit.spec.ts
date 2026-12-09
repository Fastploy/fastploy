import { createHash, createHmac } from "node:crypto";
import { mintR2Credentials } from "./r2-temporary-credentials.utils";

const parent = {
    accountId: "acc123",
    endpoint: "https://acc123.r2.cloudflarestorage.com",
    accessKeyId: "parent-key",
    secretAccessKey: "parent-secret",
};

function decode(sessionToken: string) {
    const jwt = Buffer.from(sessionToken, "base64")
        .toString()
        .replace(/^jwt\//, "");
    const [header, payload, signature] = jwt.split(".");
    return { jwt, header: JSON.parse(Buffer.from(header, "base64url").toString()), payload, signature };
}

it("signs a JWT with the parent secret and derives the secret and session token from it", () => {
    const now = Date.parse("2026-10-01T00:00:00Z");
    const credentials = mintR2Credentials(
        parent,
        {
            bucket: "fastploy-backups",
            actions: ["PutObject", "CreateMultipartUpload", "UploadPart", "CompleteMultipartUpload"],
            prefixes: ["organizations/org-1/"],
            ttlSeconds: 3600,
        },
        now,
    );
    const { jwt, header, payload, signature } = decode(credentials.sessionToken);
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
        bucket: "fastploy-backups",
        actions: ["PutObject", "CreateMultipartUpload", "UploadPart", "CompleteMultipartUpload"],
        paths: { prefixPaths: ["organizations/org-1/"], objectPaths: [] },
        sub: "acc123",
        iss: "parent-key",
        aud: "acc123.r2.cloudflarestorage.com",
        iat: now / 1000,
        exp: now / 1000 + 3600,
    });
    const [head, body] = jwt.split(".");
    expect(signature).toBe(createHmac("sha256", "parent-secret").update(`${head}.${body}`).digest("base64url"));
    expect(credentials).toMatchObject({
        accessKeyId: "parent-key",
        secretAccessKey: createHash("sha256").update(jwt).digest("hex"),
        expiresAt: new Date(now + 3_600_000),
    });
});
