import type { UserGroup } from "@prisma/client";

export type UserExtended = {
    id: string;
    memberId: string;
    userGroup: UserGroup | null;
    userGroupId: string | null;
    organizationRole: string;
    name: string;
    email: string;
    createdAt: Date;
    updatedAt: Date;
};
