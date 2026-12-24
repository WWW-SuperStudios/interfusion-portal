/** The name of one of Interfusion's own tools, as an agent and the screens know it. */
/** The screens know the card by the name of the tool that made it. */
export const nameOf = (id: string) => (id === "thread.finish" ? "converge" : id.replace(".", "_"));

/** What an agent called: a command it found and ran is that command, not the tool that ran it. */
export function called({ name, input }: { readonly name: string; readonly input: unknown }) {
  const [, server] = /^(.*(?:__|\.))run_command$/.exec(name) ?? [];
  const said = input as { readonly id?: unknown; readonly input?: unknown } | null;
  return server?.includes("interfusion") && typeof said?.id === "string"
    ? { name: `${server}${nameOf(said.id)}`, input: said.input ?? {} }
    : { name, input };
}
