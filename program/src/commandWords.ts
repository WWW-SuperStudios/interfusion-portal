/** How a command reads: its line, its flags and its help. The command line prints it, the docs keep it. */
type Json = Readonly<Record<string, unknown>>;

/** One thing a command takes. */
export interface Field {
  readonly name: string;
  readonly required: boolean;
  /** Whether leaving it empty on purpose means something else than leaving it out. */
  readonly clears: boolean;
  /** Its JSON Schema, without the empty branch. */
  readonly shape: Json;
  readonly about: string;
}

/** One thing that can be done, as the command line and an agent read it. */
export interface Described {
  readonly id: string;
  /** Whether this caller may, or only the person. */
  readonly may: boolean;
  readonly summary: string;
  readonly help: string;
  readonly args: ReadonlyArray<string>;
  /** What shows the revision a change starts from. */
  readonly reads: string | null;
  /** What a person reads of each thing in the answer; null for all of it. */
  readonly shows: ReadonlyArray<string> | null;
  /** The field the command line fills with the environment of its shell. */
  readonly env: string | null;
  /** The field of the answer the command line ends with. */
  readonly exits: string | null;
  /** What says, for the same key, what this one waits for. */
  readonly tells: string | null;
  /** Whether the thing alone, without a verb, is this. */
  readonly bare: boolean;
  /** The names it had before. */
  readonly was: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<Field>;
}

export const flagOf = (name: string) =>
  `--${name.replace(/Id$/, "").replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
const shapes = ({ shape }: Field): ReadonlyArray<Json> =>
  Array.isArray(shape["anyOf"]) ? (shape["anyOf"] as ReadonlyArray<Json>) : [shape];
export const has = (field: Field, type: string) =>
  shapes(field).some((one) => one["type"] === type);
export const choices = (field: Field) =>
  shapes(field).flatMap((one) => (one["enum"] as ReadonlyArray<unknown> | undefined) ?? []);

export const line = ({ id, args, bare, fields }: Described) =>
  [
    `interfusion ${bare ? id.split(".")[0] : id.replace(".", " ")}`,
    ...args.map((name) =>
      fields.find((one) => one.name === name)?.required === true ? `<${name}>` : `[${name}]`,
    ),
  ].join(" ");

export function usage(command: Described): string {
  const flags = command.fields
    .filter(({ name }) => name !== "revision")
    .map((field) => {
      const values = choices(field);
      const name = command.args.includes(field.name) ? `<${field.name}>` : flagOf(field.name);
      return [name, `${field.about}${values.length > 0 ? ` (${values.join(", ")})` : ""}`] as const;
    });
  const wide = Math.max(...flags.map(([name]) => name.length), 0);
  return [
    line(command),
    "",
    `${command.summary} ${command.help}`,
    "",
    ...flags.map(([name, about]) => `  ${name.padEnd(wide)}  ${about}`),
  ].join("\n");
}
