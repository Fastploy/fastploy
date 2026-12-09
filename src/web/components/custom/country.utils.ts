/** The UN regions Natural Earth lists, for the codes DB-IP Lite Country uses. */
const COUNTRY_REGIONS = {
    Europe: "AD AL AT AX BA BE BG BY CH CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM UA VA XK".split(
        " ",
    ),
    Asia: "AE AF AM AZ BD BH BN BT CN CY GE HK ID IL IN IQ IR JO JP KG KH KP KR KW KZ LA LB LK MM MN MO MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR TW UZ VN YE".split(
        " ",
    ),
    Americas:
        "AG AI AR AW BB BL BM BO BQ BR BS BZ CA CL CO CR CU CW DM DO EC FK GD GF GL GP GS GT GY HN HT JM KN KY LC MF MQ MS MX NI PA PE PM PR PY SR SV SX TC TT US UY VC VE VG VI".split(
            " ",
        ),
    Africa: "AO BF BI BJ BV BW CD CF CG CI CM CV DJ DZ EG EH ER ET GA GH GM GN GQ GW HM IO KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TF TG TN TZ UG YT ZA ZM ZW".split(
        " ",
    ),
    Oceania: "AS AU CC CK CX FJ FM GU KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV UM VU WF WS".split(" "),
} satisfies Record<string, string[]>;

export type CountryRegion = keyof typeof COUNTRY_REGIONS;

export const REGIONS = Object.keys(COUNTRY_REGIONS).sort() as CountryRegion[];

export const countriesOf = (region: CountryRegion): string[] => COUNTRY_REGIONS[region];

const names = new Intl.DisplayNames(["en"], { type: "region" });

/** "Germany" for DE; the code itself when the browser does not know it. */
export function countryName(code: string) {
    try {
        return names.of(code) ?? code;
    } catch {
        return code;
    }
}

export const ALL_COUNTRIES: string[] = Object.values(COUNTRY_REGIONS)
    .flat()
    .sort((a, b) => countryName(a).localeCompare(countryName(b)));
