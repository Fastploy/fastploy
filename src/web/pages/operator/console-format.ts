import { formatNumber } from "@/shared/format/number";

/** A count as the console writes it, with thousands separated. */
export const fmt = formatNumber;

/** A count and its noun: "1 Server", "3 Servers". */
export const plural = (count: number, word: string) => `${fmt(count)} ${word}${count === 1 ? "" : "s"}`;
