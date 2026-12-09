export enum RolePermissionEnum {
    READ = "READ",
    READWRITE = "READWRITE",
}

/** The member roles that may do everything in their Organization. */
export const organizationAdminRoles = ["owner", "admin"];

/** The built-in group every Organization has: it reads and deploys every Project. */
export const memberGroupName = "Member";

/** The access that makes a member an admin; any other access names the group they join. */
export const ADMIN_ACCESS = "admin";
