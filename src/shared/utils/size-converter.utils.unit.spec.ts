import { SizeConverter } from "@/shared/utils/size-converter.utils";

describe("SizeConverter", () => {
    describe("convertBytesToReadableSize", () => {
        it("should convert bytes to human-readable format", () => {
            expect(SizeConverter.convertBytesToReadableSize(1024)).toBe("1 KB");
            expect(SizeConverter.convertBytesToReadableSize(1024 * 1024)).toBe("1 MB");
            expect(SizeConverter.convertBytesToReadableSize(1024 * 1024 * 1024)).toBe("1 GB");
            expect(SizeConverter.convertBytesToReadableSize(1500)).toBe("1.46 KB");
        });

        it("should handle zero bytes", () => {
            expect(SizeConverter.convertBytesToReadableSize(0)).toBe("0 B");
        });

        it("should handle NaN input", () => {
            expect(SizeConverter.convertBytesToReadableSize(NaN)).toBe("0 B");
        });

        it("should hide size unit if hideSize is true", () => {
            expect(SizeConverter.convertBytesToReadableSize(1024, 0, true)).toBe("1");
        });
    });

    describe("fromBytesToMegabytes", () => {
        it("should convert bytes to megabytes", () => {
            expect(SizeConverter.fromBytesToMegabytes(1024 * 1024)).toBe(1);
        });
    });

    describe("fromMegabytesToBytes", () => {
        it("should convert megabytes to bytes", () => {
            expect(SizeConverter.fromMegabytesToBytes(1)).toBe(1024 * 1024);
        });
    });
});
