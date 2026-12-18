import { createContext, use } from "react";
import type { CanvasBackup } from "@/shared/contracts/app/projects";

const NO_BACKUPS: CanvasBackup[] = [];
const BackupsContext = createContext<CanvasBackup[]>(NO_BACKUPS);

/** The canvas read's backup schedules, for the database cards React Flow draws far below the read. */
export const CanvasBackupsProvider = BackupsContext.Provider;

/** The enabled backup schedules of one App; none when it isn't backed up. */
export function useAppBackups(appId: string) {
    return use(BackupsContext).filter((backup) => backup.appId === appId);
}
