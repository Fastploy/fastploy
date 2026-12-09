import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { hashPassword } from "better-auth/crypto";
import { memberGroupName } from "@/shared/model/role-extended.model";

/** Every seeded account signs in with this password. It is test data, not a secret. */
export const PASSWORD = "e2e-smoke-Passw0rd-2026";

export const USERS = {
    owner: "owner@acme.example.com",
    admin: "admin@acme.example.com",
    member: "member@acme.example.com",
    operator: "operator@fastploy.example.com",
} as const;
export type Role = keyof typeof USERS;

/** A verified account with a password, as registration and the development seed create it. */
export async function createUser(
    db: Prisma.TransactionClient,
    email: string,
    { role = "user", name = email, createdAt = new Date() }: { role?: string; name?: string; createdAt?: Date } = {},
) {
    const id = randomUUID();
    await db.user.create({ data: { id, name, email, emailVerified: true, role, createdAt } });
    await db.account.create({
        data: {
            id: randomUUID(),
            accountId: id,
            providerId: "credential",
            userId: id,
            password: await hashPassword(PASSWORD),
        },
    });
    return id;
}

/** An Organization with its built-in Member group, as registration creates it. */
export async function createOrganization(
    db: Prisma.TransactionClient,
    name: string,
    ownerId: string,
    createdAt = new Date(),
) {
    const id = randomUUID();
    const slug = `${name.toLowerCase().replaceAll(/\W+/g, "-")}-${id.slice(0, 8)}`;
    await db.organization.create({ data: { id, name, slug, createdAt } });
    await db.userGroup.create({ data: { organizationId: id, name: memberGroupName, everyProject: true } });
    await addMember(db, id, ownerId, "owner", createdAt);
    return id;
}

/** Joins an account to an Organization; a Member joins its built-in Member group. */
export async function addMember(
    db: Prisma.TransactionClient,
    organizationId: string,
    userId: string,
    role: "owner" | "admin" | "member",
    createdAt = new Date(),
) {
    const group =
        role === "member"
            ? await db.userGroup.findFirstOrThrow({ where: { organizationId, name: memberGroupName } })
            : undefined;
    await db.member.create({
        data: { id: randomUUID(), organizationId, userId, role, userGroupId: group?.id, createdAt },
    });
}
