import * as Schema from "effect/Schema";

/** Which kind of credential the tool runs with. */
export const ServerProviderAuthWay = Schema.Literals([
  "account",
  "token",
  "apiKey",
  "cloud",
  "endpoint",
]);
export type ServerProviderAuthWay = typeof ServerProviderAuthWay.Type;
