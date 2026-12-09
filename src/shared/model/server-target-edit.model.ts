import * as z from "zod";

/** The form of a dialog that takes Volumes to a Server it chooses: a Volume move, a restore on another Server. */
export const serverTargetFormZodModel = z.object({ serverId: z.string().min(1, "Choose a Server.") });
export type ServerTargetValues = z.infer<typeof serverTargetFormZodModel>;
