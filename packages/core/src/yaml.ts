import { parse, stringify } from "yaml";

/** YAML for the other packages, so that only this one depends on the parser. */
export const readYaml = (text: string): unknown => parse(text, { maxAliasCount: 0 });
export const writeYaml = (value: unknown): string => stringify(value, { lineWidth: 0 });
