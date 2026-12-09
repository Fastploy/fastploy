import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import dataAccess from "../adapters/db.client";
import { candidateMonths, parseDbIpCountryCsv } from "./ip-country.utils";

const DATASET_ID = "dbip-country-lite";
/** The monthly file is about 4.5 MB compressed and 31 MB as text; anything far larger is not it. */
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

/** Joined by newlines to keep the control plane's memory low. */
type CountryRanges = { sha256: string; month: string; countries: Map<string, string> };

const cache = globalThis as unknown as { fastployCountryRanges?: CountryRanges };

/** From DB-IP Lite Country (CC BY 4.0, https://db-ip.com). A failed or unreadable download keeps the last good copy. */
class IpCountryService {
    async refresh(now = new Date()): Promise<boolean> {
        const stored = await dataAccess.client.ipCountryDataset.findUnique({
            where: { id: DATASET_ID },
            select: { month: true },
        });
        const [current, previous] = candidateMonths(now);
        if (stored?.month === current) return false;
        const months = stored?.month === previous ? [current] : [current, previous];
        const errors: string[] = [];
        for (const month of months) {
            try {
                await this.store(month, await download(month));
                return true;
            } catch (error) {
                errors.push(error instanceof Error ? error.message : String(error));
            }
        }
        if (!stored) throw new Error(`DB-IP country data could not be downloaded: ${errors.join("; ")}`);
        console.warn(`[Traffic blocking] Kept DB-IP data of ${stored.month}: ${errors.join("; ")}`);
        return false;
    }

    async ranges(): Promise<CountryRanges | undefined> {
        const sha256 = await this.currentSha256();
        if (!sha256) return undefined;
        if (cache.fastployCountryRanges?.sha256 === sha256) return cache.fastployCountryRanges;
        const dataset = await dataAccess.client.ipCountryDataset.findUnique({
            where: { id: DATASET_ID },
            select: { data: true, month: true, sha256: true },
        });
        if (!dataset) return undefined;
        cache.fastployCountryRanges = {
            sha256: dataset.sha256,
            month: dataset.month,
            countries: parseDbIpCountryCsv(gunzipSync(dataset.data).toString("utf8")),
        };
        return cache.fastployCountryRanges;
    }

    async currentSha256(): Promise<string | undefined> {
        const dataset = await dataAccess.client.ipCountryDataset.findUnique({
            where: { id: DATASET_ID },
            select: { sha256: true },
        });
        return dataset?.sha256;
    }

    async currentMonth(): Promise<string | null> {
        const dataset = await dataAccess.client.ipCountryDataset.findUnique({
            where: { id: DATASET_ID },
            select: { month: true },
        });
        return dataset?.month ?? null;
    }

    private async store(month: string, data: Buffer) {
        const countries = parseDbIpCountryCsv(gunzipSync(data).toString("utf8"));
        const rangeCount = [...countries.values()].reduce((total, list) => total + list.split("\n").length, 0);
        const sha256 = createHash("sha256").update(data).digest("hex");
        const values = { month, data: new Uint8Array(data), sha256, rangeCount, fetchedAt: new Date() };
        await dataAccess.client.ipCountryDataset.upsert({
            where: { id: DATASET_ID },
            create: { id: DATASET_ID, ...values },
            update: values,
        });
        cache.fastployCountryRanges = { sha256, month, countries };
    }
}

async function download(month: string): Promise<Buffer> {
    const response = await fetch(`https://download.db-ip.com/free/dbip-country-lite-${month}.csv.gz`, {
        cache: "no-store",
        signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`DB-IP answered ${response.status} for ${month}`);
    if (Number(response.headers.get("content-length")) > MAX_DOWNLOAD_BYTES) {
        throw new Error(`DB-IP file of ${month} is larger than expected`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_DOWNLOAD_BYTES) throw new Error(`DB-IP file of ${month} is larger than expected`);
    return data;
}

const ipCountryService = new IpCountryService();
export default ipCountryService;
