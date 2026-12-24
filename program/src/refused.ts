/** A request the core understood and says no to, in words for the person or agent that asked. */
export class Refused extends Error {
  override readonly name = "Refused";
}
