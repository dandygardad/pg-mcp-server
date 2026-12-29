import pg from "pg";

type Parse = (value: string) => unknown;

const asText: Parse = (value) => value;

// JSON has no NaN or Infinity and would turn them into null.
const parseFloatValue: Parse = (value) => (Number.isFinite(Number(value)) ? Number(value) : value);

/** Every float keeps 15 digits. A longer number is kept as text unless it survives the conversion. */
const isExact = (token: string) =>
  Number.isFinite(Number(token)) && (String(Number(token)) === token || token.replace(/e.*/i, "").replace(/\D/g, "").length <= 15);

// Strings are matched first, so digits inside them are left alone.
const parseJson: Parse = (value) =>
  JSON.parse(value.replace(/"(?:[^"\\]+|\\.)*"|-?\d[\d.eE+-]*/g, (token) => (token.startsWith('"') || isExact(token) ? token : `"${token}"`)));

const parseTextArray: Parse = pg.types.getTypeParser(1009 as number); // text[]
const arrayOf = (parse: Parse): Parse => {
  const convert = (item: unknown): unknown => (Array.isArray(item) ? item.map(convert) : item === null ? null : parse(item as string));
  return (value) => convert(parseTextArray(value));
};

// The default parsers shift time zones and round numbers.
const PARSERS: Record<number, Parse> = {
  17: asText, // bytea
  1082: asText, // date
  1114: asText, // timestamp
  1184: asText, // timestamptz
  700: parseFloatValue, // float4
  701: parseFloatValue, // float8
  114: parseJson, // json
  3802: parseJson, // jsonb
  1001: parseTextArray, // bytea[]
  1182: parseTextArray, // date[]
  1115: parseTextArray, // timestamp[]
  1185: parseTextArray, // timestamptz[]
  1231: parseTextArray, // numeric[]
  1021: arrayOf(parseFloatValue), // float4[]
  1022: arrayOf(parseFloatValue), // float8[]
  199: arrayOf(parseJson), // json[]
  3807: arrayOf(parseJson), // jsonb[]
};

export const resultTypes = { getTypeParser: (oid: number, format?: any): any => PARSERS[oid] ?? pg.types.getTypeParser(oid, format) };

/** Gives repeated names a number: id, id_2. Otherwise a join would lose all but the last of them. */
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let unique = name;
    for (let n = 2; used.has(unique) || (unique !== name && names.includes(unique)); n++) unique = `${name}_${n}`;
    used.add(unique);
    return unique;
  });
}
