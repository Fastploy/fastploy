const FIRST = Date.parse("0001-01-01T00:00:00Z");
const END = Date.parse("9999-01-01T00:00:00Z");

/**
 * PostgreSQL's driver reads a year of five digits back as no date at all, which fails whatever reads that row among
 * other organizations'. So a time a Server reports has a year of four, in UTC too.
 */
export const isStorableTime = (at: Date) => at.getTime() >= FIRST && at.getTime() < END;
