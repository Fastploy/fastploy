import { stringToDate, stringToNumber, stringToOptionalDate, stringToOptionalNumber } from "@/shared/utils/zod.utils";

describe("stringToNumber", () => {
    it("should transform string to number", () => {
        expect(stringToNumber.parse("123")).toBe(123);
    });

    it("should return null for invalid number string", () => {
        expect(stringToNumber.safeParse("abc").success).toBe(false);
    });

    it("should return number as is", () => {
        expect(stringToNumber.parse(123)).toBe(123);
    });
});

describe("stringToOptionalNumber", () => {
    it("should transform string to number", () => {
        expect(stringToOptionalNumber.parse("123")).toBe(123);
    });

    it("should return null for invalid number string", () => {
        expect(stringToOptionalNumber.parse("abc")).toBeNull();
    });

    it("should return number as is", () => {
        expect(stringToOptionalNumber.parse(123)).toBe(123);
    });

    it("should return null for null or undefined", () => {
        expect(stringToOptionalNumber.parse(null)).toBeNull();
        expect(stringToOptionalNumber.parse(undefined)).toBeNull();
    });
});

describe("stringToOptionalDate", () => {
    it("should transform string to date", () => {
        const date = new Date("2023-01-01");
        expect(stringToOptionalDate.parse("2023-01-01")).toEqual(date);
    });

    it("should return null for invalid date string", () => {
        expect(stringToOptionalDate.parse("invalid-date")).toBeNull();
    });

    it("should return date as is", () => {
        const date = new Date("2023-01-01");
        expect(stringToOptionalDate.parse(date)).toEqual(date);
    });

    it("should return null for null or undefined", () => {
        expect(stringToOptionalDate.parse(null)).toBeNull();
        expect(stringToOptionalDate.parse(undefined)).toBeNull();
    });
});

describe("stringToDate", () => {
    it("should transform string to date", () => {
        const date = new Date("2023-01-01");
        expect(stringToDate.parse("2023-01-01")).toEqual(date);
    });

    it("should return null for invalid date string", () => {
        expect(stringToDate.safeParse("invalid-date").success).toBe(false);
    });

    it("should return date as is", () => {
        const date = new Date("2023-01-01");
        expect(stringToDate.parse(date)).toEqual(date);
    });
});

describe("conversion boundaries", () => {
    it("retains parseFloat prefixes and the optional-number positivity restriction", () => {
        expect(stringToNumber.parse("12.5px")).toBe(12.5);
        expect(stringToOptionalNumber.parse("12.5px")).toBe(12.5);
        for (const value of [0, -1, "0", "-1"]) {
            expect(stringToNumber.safeParse(value).success).toBe(true);
            expect(stringToOptionalNumber.safeParse(value).success).toBe(false);
        }
        for (const value of ["", "invalid"]) {
            expect(stringToNumber.safeParse(value).success).toBe(false);
            expect(stringToOptionalNumber.parse(value)).toBeNull();
        }
        expect(stringToNumber.parse("Infinity")).toBe(Infinity);
        expect(stringToOptionalNumber.safeParse("Infinity").success).toBe(false);
    });

    it("keeps missing required values invalid and rejects invalid Date objects before conversion", () => {
        for (const value of [null, undefined]) {
            expect(stringToNumber.safeParse(value).success).toBe(false);
            expect(stringToDate.safeParse(value).success).toBe(false);
            expect(stringToOptionalDate.parse(value)).toBeNull();
        }
        expect(stringToDate.safeParse(new Date("invalid")).success).toBe(false);
        expect(stringToOptionalDate.safeParse(new Date("invalid")).success).toBe(false);
        expect(stringToOptionalDate.parse("")).toBeNull();
    });
});
