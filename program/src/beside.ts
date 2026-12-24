import * as NodePath from "node:path";

/** A program that runs on its own, beside the one that starts it: TypeScript here, JavaScript in a bundle. */
export const beside = (
  name: string,
  { dirname, filename }: Pick<ImportMeta, "dirname" | "filename"> = import.meta,
): string => NodePath.join(dirname, `${name}${NodePath.extname(filename)}`);
