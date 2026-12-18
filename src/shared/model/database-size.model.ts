import * as z from "zod";
import { formatMegabytes, formatMillicores } from "@/shared/format/number";

/**
 * The bounds a new database's size may take: CPU in millicores, memory and Volume in MB, as an App and its Volume
 * store them. Past them no Server could place it; the Volume's own floor depends on the engine.
 */
export const DATABASE_SIZE_LIMITS = {
    cpuReservation: { min: 100, max: 64_000 },
    memoryReservation: { min: 128, max: 256 * 1_024 },
    volumeSize: { min: 1_024, max: 16 * 1_024 * 1_024 },
} as const;

const { cpuReservation, memoryReservation, volumeSize } = DATABASE_SIZE_LIMITS;

/** A reservation of none leaves the database to use what its Server has free, as an App without one does. */
export const databaseSizeZodModel = z.object({
    cpuReservation: z
        .number()
        .int()
        .min(cpuReservation.min, `Reserve at least ${formatMillicores(cpuReservation.min)}, or none.`)
        .max(cpuReservation.max, `Reserve at most ${formatMillicores(cpuReservation.max)}.`)
        .nullable(),
    memoryReservation: z
        .number()
        .int()
        .min(memoryReservation.min, `Reserve at least ${formatMegabytes(memoryReservation.min)} of memory, or none.`)
        .max(memoryReservation.max, `Reserve at most ${formatMegabytes(memoryReservation.max)} of memory.`)
        .nullable(),
    volumeSize: z
        .number()
        .int()
        .min(volumeSize.min, `A Volume needs at least ${formatMegabytes(volumeSize.min)}.`)
        .max(volumeSize.max, `A Volume holds at most ${formatMegabytes(volumeSize.max)}.`),
});

export type DatabaseSize = z.infer<typeof databaseSizeZodModel>;
