export const SizeConverter = {
    /** 1024 -> 1 KB, 1024 * 1024 -> 1 MB. */
    convertBytesToReadableSize(bytes: number, fractionDigits = 2, hideSize = false): string {
        if (Number.isNaN(bytes) || bytes === 0) {
            return "0 B";
        }
        const sizes = ["B", "KB", "MB", "GB", "TB"];
        const i = Math.floor(Math.log(bytes) / Math.log(1024));
        return parseFloat((bytes / 1024 ** i).toFixed(fractionDigits)) + (hideSize ? "" : ` ${sizes[i]}`);
    },
    fromBytesToMegabytes(bytes: number): number {
        return bytes / 1024 / 1024;
    },
    fromMegabytesToBytes(megabytes: number): number {
        return megabytes * 1024 * 1024;
    },
};
