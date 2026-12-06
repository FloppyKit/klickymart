/**
 * GO-KM-AREA: the two closed lists behind the stall wall's area filter. They are constants in this file and are never
 * fetched at request time. A country is one ISO 3166-1 alpha-2 code and its English short name; a metro is one US
 * metropolitan statistical area slug and its label.
 *
 * An area is cheap to claim, so it is not trust, not a score and not a rank. The filter only hides cards: it never
 * reorders them, and `place` stays free text that is never parsed into a country or a metro.
 */

/** The 249 ISO 3166-1 alpha-2 codes, in code order, each with its English short name. `gb` is the United Kingdom;
 *  `uk` is not a code. Nothing is added to or dropped from this list. */
export const COUNTRIES: ReadonlyArray<readonly [string, string]> = [
  ["ad", "Andorra"],
  ["ae", "United Arab Emirates"],
  ["af", "Afghanistan"],
  ["ag", "Antigua and Barbuda"],
  ["ai", "Anguilla"],
  ["al", "Albania"],
  ["am", "Armenia"],
  ["ao", "Angola"],
  ["aq", "Antarctica"],
  ["ar", "Argentina"],
  ["as", "American Samoa"],
  ["at", "Austria"],
  ["au", "Australia"],
  ["aw", "Aruba"],
  ["ax", "Åland Islands"],
  ["az", "Azerbaijan"],
  ["ba", "Bosnia and Herzegovina"],
  ["bb", "Barbados"],
  ["bd", "Bangladesh"],
  ["be", "Belgium"],
  ["bf", "Burkina Faso"],
  ["bg", "Bulgaria"],
  ["bh", "Bahrain"],
  ["bi", "Burundi"],
  ["bj", "Benin"],
  ["bl", "Saint Barthélemy"],
  ["bm", "Bermuda"],
  ["bn", "Brunei Darussalam"],
  ["bo", "Bolivia, Plurinational State of"],
  ["bq", "Bonaire, Sint Eustatius and Saba"],
  ["br", "Brazil"],
  ["bs", "Bahamas"],
  ["bt", "Bhutan"],
  ["bv", "Bouvet Island"],
  ["bw", "Botswana"],
  ["by", "Belarus"],
  ["bz", "Belize"],
  ["ca", "Canada"],
  ["cc", "Cocos (Keeling) Islands"],
  ["cd", "Congo, Democratic Republic of the"],
  ["cf", "Central African Republic"],
  ["cg", "Congo"],
  ["ch", "Switzerland"],
  ["ci", "Côte d'Ivoire"],
  ["ck", "Cook Islands"],
  ["cl", "Chile"],
  ["cm", "Cameroon"],
  ["cn", "China"],
  ["co", "Colombia"],
  ["cr", "Costa Rica"],
  ["cu", "Cuba"],
  ["cv", "Cabo Verde"],
  ["cw", "Curaçao"],
  ["cx", "Christmas Island"],
  ["cy", "Cyprus"],
  ["cz", "Czechia"],
  ["de", "Germany"],
  ["dj", "Djibouti"],
  ["dk", "Denmark"],
  ["dm", "Dominica"],
  ["do", "Dominican Republic"],
  ["dz", "Algeria"],
  ["ec", "Ecuador"],
  ["ee", "Estonia"],
  ["eg", "Egypt"],
  ["eh", "Western Sahara"],
  ["er", "Eritrea"],
  ["es", "Spain"],
  ["et", "Ethiopia"],
  ["fi", "Finland"],
  ["fj", "Fiji"],
  ["fk", "Falkland Islands (Malvinas)"],
  ["fm", "Micronesia, Federated States of"],
  ["fo", "Faroe Islands"],
  ["fr", "France"],
  ["ga", "Gabon"],
  ["gb", "United Kingdom of Great Britain and Northern Ireland"],
  ["gd", "Grenada"],
  ["ge", "Georgia"],
  ["gf", "French Guiana"],
  ["gg", "Guernsey"],
  ["gh", "Ghana"],
  ["gi", "Gibraltar"],
  ["gl", "Greenland"],
  ["gm", "Gambia"],
  ["gn", "Guinea"],
  ["gp", "Guadeloupe"],
  ["gq", "Equatorial Guinea"],
  ["gr", "Greece"],
  ["gs", "South Georgia and the South Sandwich Islands"],
  ["gt", "Guatemala"],
  ["gu", "Guam"],
  ["gw", "Guinea-Bissau"],
  ["gy", "Guyana"],
  ["hk", "Hong Kong"],
  ["hm", "Heard Island and McDonald Islands"],
  ["hn", "Honduras"],
  ["hr", "Croatia"],
  ["ht", "Haiti"],
  ["hu", "Hungary"],
  ["id", "Indonesia"],
  ["ie", "Ireland"],
  ["il", "Israel"],
  ["im", "Isle of Man"],
  ["in", "India"],
  ["io", "British Indian Ocean Territory"],
  ["iq", "Iraq"],
  ["ir", "Iran, Islamic Republic of"],
  ["is", "Iceland"],
  ["it", "Italy"],
  ["je", "Jersey"],
  ["jm", "Jamaica"],
  ["jo", "Jordan"],
  ["jp", "Japan"],
  ["ke", "Kenya"],
  ["kg", "Kyrgyzstan"],
  ["kh", "Cambodia"],
  ["ki", "Kiribati"],
  ["km", "Comoros"],
  ["kn", "Saint Kitts and Nevis"],
  ["kp", "Korea, Democratic People's Republic of"],
  ["kr", "Korea, Republic of"],
  ["kw", "Kuwait"],
  ["ky", "Cayman Islands"],
  ["kz", "Kazakhstan"],
  ["la", "Lao People's Democratic Republic"],
  ["lb", "Lebanon"],
  ["lc", "Saint Lucia"],
  ["li", "Liechtenstein"],
  ["lk", "Sri Lanka"],
  ["lr", "Liberia"],
  ["ls", "Lesotho"],
  ["lt", "Lithuania"],
  ["lu", "Luxembourg"],
  ["lv", "Latvia"],
  ["ly", "Libya"],
  ["ma", "Morocco"],
  ["mc", "Monaco"],
  ["md", "Moldova, Republic of"],
  ["me", "Montenegro"],
  ["mf", "Saint Martin (French part)"],
  ["mg", "Madagascar"],
  ["mh", "Marshall Islands"],
  ["mk", "North Macedonia"],
  ["ml", "Mali"],
  ["mm", "Myanmar"],
  ["mn", "Mongolia"],
  ["mo", "Macao"],
  ["mp", "Northern Mariana Islands"],
  ["mq", "Martinique"],
  ["mr", "Mauritania"],
  ["ms", "Montserrat"],
  ["mt", "Malta"],
  ["mu", "Mauritius"],
  ["mv", "Maldives"],
  ["mw", "Malawi"],
  ["mx", "Mexico"],
  ["my", "Malaysia"],
  ["mz", "Mozambique"],
  ["na", "Namibia"],
  ["nc", "New Caledonia"],
  ["ne", "Niger"],
  ["nf", "Norfolk Island"],
  ["ng", "Nigeria"],
  ["ni", "Nicaragua"],
  ["nl", "Netherlands, Kingdom of the"],
  ["no", "Norway"],
  ["np", "Nepal"],
  ["nr", "Nauru"],
  ["nu", "Niue"],
  ["nz", "New Zealand"],
  ["om", "Oman"],
  ["pa", "Panama"],
  ["pe", "Peru"],
  ["pf", "French Polynesia"],
  ["pg", "Papua New Guinea"],
  ["ph", "Philippines"],
  ["pk", "Pakistan"],
  ["pl", "Poland"],
  ["pm", "Saint Pierre and Miquelon"],
  ["pn", "Pitcairn"],
  ["pr", "Puerto Rico"],
  ["ps", "Palestine, State of"],
  ["pt", "Portugal"],
  ["pw", "Palau"],
  ["py", "Paraguay"],
  ["qa", "Qatar"],
  ["re", "Réunion"],
  ["ro", "Romania"],
  ["rs", "Serbia"],
  ["ru", "Russian Federation"],
  ["rw", "Rwanda"],
  ["sa", "Saudi Arabia"],
  ["sb", "Solomon Islands"],
  ["sc", "Seychelles"],
  ["sd", "Sudan"],
  ["se", "Sweden"],
  ["sg", "Singapore"],
  ["sh", "Saint Helena, Ascension and Tristan da Cunha"],
  ["si", "Slovenia"],
  ["sj", "Svalbard and Jan Mayen"],
  ["sk", "Slovakia"],
  ["sl", "Sierra Leone"],
  ["sm", "San Marino"],
  ["sn", "Senegal"],
  ["so", "Somalia"],
  ["sr", "Suriname"],
  ["ss", "South Sudan"],
  ["st", "Sao Tome and Principe"],
  ["sv", "El Salvador"],
  ["sx", "Sint Maarten (Dutch part)"],
  ["sy", "Syrian Arab Republic"],
  ["sz", "Eswatini"],
  ["tc", "Turks and Caicos Islands"],
  ["td", "Chad"],
  ["tf", "French Southern Territories"],
  ["tg", "Togo"],
  ["th", "Thailand"],
  ["tj", "Tajikistan"],
  ["tk", "Tokelau"],
  ["tl", "Timor-Leste"],
  ["tm", "Turkmenistan"],
  ["tn", "Tunisia"],
  ["to", "Tonga"],
  ["tr", "Türkiye"],
  ["tt", "Trinidad and Tobago"],
  ["tv", "Tuvalu"],
  ["tw", "Taiwan, Province of China"],
  ["tz", "Tanzania, United Republic of"],
  ["ua", "Ukraine"],
  ["ug", "Uganda"],
  ["um", "United States Minor Outlying Islands"],
  ["us", "United States of America"],
  ["uy", "Uruguay"],
  ["uz", "Uzbekistan"],
  ["va", "Holy See"],
  ["vc", "Saint Vincent and the Grenadines"],
  ["ve", "Venezuela, Bolivarian Republic of"],
  ["vg", "Virgin Islands (British)"],
  ["vi", "Virgin Islands (U.S.)"],
  ["vn", "Viet Nam"],
  ["vu", "Vanuatu"],
  ["wf", "Wallis and Futuna"],
  ["ws", "Samoa"],
  ["ye", "Yemen"],
  ["yt", "Mayotte"],
  ["za", "South Africa"],
  ["zm", "Zambia"],
  ["zw", "Zimbabwe"],
];

/** The 40 largest US metropolitan statistical areas (Census Bureau Vintage 2024 population estimate, POPESTIMATE2024,
 *  July 1, 2024), in rank order. Kansas City is rank 31 and is ONE shelf: the Kansas City, MO-KS MSA (CBSA 28140), so
 *  there is no `kansas-city-ks` and no `kansas-city-mo`. A town is never added. Other countries are country-only. */
export const METROS: ReadonlyArray<readonly [string, string]> = [
  ["new-york", "New York"],
  ["los-angeles", "Los Angeles"],
  ["chicago", "Chicago"],
  ["dallas", "Dallas"],
  ["houston", "Houston"],
  ["miami", "Miami"],
  ["washington", "Washington"],
  ["atlanta", "Atlanta"],
  ["philadelphia", "Philadelphia"],
  ["phoenix", "Phoenix"],
  ["boston", "Boston"],
  ["riverside", "Riverside"],
  ["san-francisco", "San Francisco"],
  ["detroit", "Detroit"],
  ["seattle", "Seattle"],
  ["minneapolis", "Minneapolis"],
  ["tampa", "Tampa"],
  ["san-diego", "San Diego"],
  ["denver", "Denver"],
  ["orlando", "Orlando"],
  ["charlotte", "Charlotte"],
  ["baltimore", "Baltimore"],
  ["st-louis", "St. Louis"],
  ["san-antonio", "San Antonio"],
  ["austin", "Austin"],
  ["portland", "Portland"],
  ["sacramento", "Sacramento"],
  ["pittsburgh", "Pittsburgh"],
  ["las-vegas", "Las Vegas"],
  ["cincinnati", "Cincinnati"],
  ["kansas-city", "Kansas City"],
  ["columbus", "Columbus"],
  ["indianapolis", "Indianapolis"],
  ["cleveland", "Cleveland"],
  ["nashville", "Nashville"],
  ["san-jose", "San Jose"],
  ["virginia-beach", "Virginia Beach"],
  ["jacksonville", "Jacksonville"],
  ["providence", "Providence"],
  ["milwaukee", "Milwaukee"],
];

const COUNTRY_CODES: ReadonlySet<string> = new Set(COUNTRIES.map(([code]) => code));
const COUNTRY_NAMES: ReadonlyMap<string, string> = new Map(COUNTRIES);
const METRO_SLUGS: ReadonlySet<string> = new Set(METROS.map(([slug]) => slug));
const METRO_LABELS: ReadonlyMap<string, string> = new Map(METROS);

/** `A-Z` or `a-z` on the closed list, stored lowercase. Anything else (including `uk`, `usa`, `xx`, `zz`, CR, LF, HTML
 *  and an empty string) is no country at all: the caller decides whether that is a rejection or no pick. */
export function normalizeCountry(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.toLowerCase();
  return COUNTRY_CODES.has(code) ? code : null;
}

/** `A-Z` or `a-z` on the closed metro list, stored lowercase. `olathe` and `kansas-city-ks` are not on it. */
export function normalizeMetro(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.toLowerCase();
  return METRO_SLUGS.has(slug) ? slug : null;
}

/** The area pick that is actually applied. An unknown country is no country pick, an unknown metro is no metro pick,
 *  a metro with a non-US country is ignored, and a metro with no country means the US and that metro. */
export interface AreaPick {
  country: string | null;
  metro: string | null;
}

export const NO_AREA: AreaPick = { country: null, metro: null };

export function areaPick(countryRaw: unknown, metroRaw: unknown): AreaPick {
  const country = normalizeCountry(countryRaw);
  const metro = normalizeMetro(metroRaw);
  if (!metro) return { country, metro: null };
  if (country === "us") return { country, metro };
  if (country === null) return { country: "us", metro };
  return { country, metro: null };
}

/** True when a pick hides anything at all. A pick with no country is the whole shelf. */
export const isAreaFilterOn = (p: AreaPick): boolean => p.country !== null;

/** The English name of a stored country code, or null when there is no code. Never guesses. */
export function countryName(code: string | null | undefined): string | null {
  if (typeof code !== "string") return null;
  return COUNTRY_NAMES.get(code) ?? null;
}

/** The list label of a stored metro slug, or null when there is no slug. */
export function metroLabel(slug: string | null | undefined): string | null {
  if (typeof slug !== "string") return null;
  return METRO_LABELS.get(slug) ?? null;
}

const METRO_BY_LABEL: ReadonlyMap<string, string> = new Map(
  METROS.map(([slug, label]) => [label.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim(), slug]),
);

/** Match either a metro slug ("new-york", "kansas-city") or its English label ("New York", "St. Louis", "St Louis"). */
export function resolveCityOrMetro(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n<>]/.test(trimmed)) return null;
  const slug = normalizeMetro(trimmed);
  if (slug) return slug;
  const norm = trimmed.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ");
  return METRO_BY_LABEL.get(norm) ?? null;
}

/** Deterministic USPS 3-digit ZIP prefix ranges -> nearest of the 40 US METROS (static, never fetched at request time). */
const ZIP3_TO_METRO: ReadonlyArray<readonly [number, number, string]> = [
  [5, 5, "new-york"],
  [6, 9, "miami"],
  [10, 27, "boston"],
  [28, 29, "providence"],
  [30, 59, "boston"],
  [60, 69, "new-york"],
  [70, 79, "new-york"],
  [80, 84, "philadelphia"],
  [85, 89, "new-york"],
  [90, 99, "new-york"],
  [100, 129, "new-york"],
  [130, 149, "cleveland"],
  [150, 168, "pittsburgh"],
  [169, 196, "philadelphia"],
  [197, 199, "philadelphia"],
  [200, 209, "washington"],
  [210, 219, "baltimore"],
  [220, 227, "washington"],
  [228, 239, "virginia-beach"],
  [240, 246, "charlotte"],
  [247, 268, "pittsburgh"],
  [270, 299, "charlotte"],
  [300, 319, "atlanta"],
  [320, 326, "jacksonville"],
  [327, 329, "orlando"],
  [330, 334, "miami"],
  [335, 339, "tampa"],
  [340, 340, "miami"],
  [341, 342, "tampa"],
  [343, 347, "orlando"],
  [348, 349, "miami"],
  [350, 369, "atlanta"],
  [370, 397, "nashville"],
  [398, 399, "atlanta"],
  [400, 419, "cincinnati"],
  [420, 427, "nashville"],
  [430, 439, "columbus"],
  [440, 449, "cleveland"],
  [450, 459, "cincinnati"],
  [460, 479, "indianapolis"],
  [480, 499, "detroit"],
  [500, 528, "minneapolis"],
  [530, 549, "milwaukee"],
  [550, 567, "minneapolis"],
  [569, 569, "washington"],
  [570, 588, "minneapolis"],
  [590, 599, "seattle"],
  [600, 619, "chicago"],
  [620, 639, "st-louis"],
  [640, 658, "kansas-city"],
  [660, 693, "kansas-city"],
  [700, 715, "houston"],
  [716, 769, "dallas"],
  [770, 779, "houston"],
  [780, 785, "san-antonio"],
  [786, 789, "austin"],
  [790, 799, "dallas"],
  [800, 831, "denver"],
  [832, 838, "portland"],
  [840, 847, "denver"],
  [850, 885, "phoenix"],
  [889, 898, "las-vegas"],
  [900, 918, "los-angeles"],
  [919, 921, "san-diego"],
  [922, 925, "riverside"],
  [926, 935, "los-angeles"],
  [936, 939, "san-jose"],
  [940, 949, "san-francisco"],
  [950, 951, "san-jose"],
  [952, 961, "sacramento"],
  [962, 966, "san-francisco"],
  [967, 969, "los-angeles"],
  [970, 979, "portland"],
  [980, 999, "seattle"],
];

/** Map a valid 5-digit US ZIP to its nearest US metro slug (40-city list). Returns null for non-ZIPs. */
export function zipToNearestMetro(zip: string): string | null {
  if (!/^\d{5}$/.test(zip)) return null;
  const p = parseInt(zip.slice(0, 3), 10);
  for (const [a, b, slug] of ZIP3_TO_METRO) {
    if (p >= a && p <= b) return slug;
  }
  return null;
}
