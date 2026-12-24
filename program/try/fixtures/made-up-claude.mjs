// A made-up Claude for trying Portal without an account: it speaks the same lines as the real one,
// writes one file for each message and commits it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

if (process.argv[2] === "auth") process.exit(0);
const out = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
const answer = (id, more) =>
  out({ type: "control_response", response: { request_id: id, ...more } });
const model = "made-up";
const about = {
  claude_code_version: "0.0.1",
  models: [
    { value: "default", resolvedModel: model },
    { value: model, resolvedModel: model, description: "Made up · for trying" },
  ],
  account: { email: "nobody@example.com", subscriptionType: "max" },
  commands: [],
};
let turn = 0;
let slow;
NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const said = JSON.parse(line);
  if (said.type === "control_request") {
    const { request_id: id, request } = said;
    if (request.subtype === "get_usage") return answer(id, { subtype: "error", error: "none" });
    if (request.subtype === "interrupt") {
      clearTimeout(slow);
      return out({ type: "result", is_error: false, result: "" });
    }
    return answer(id, {
      subtype: "success",
      response: request.subtype === "initialize" ? about : {},
    });
  }
  if (said.type !== "user") return;
  turn += 1;
  const words = said.message.content.at(-1).text;
  const say = (text) =>
    out({
      type: "assistant",
      uuid: `${turn}-${text.length}`,
      message: {
        id: `${turn}-${text.length}`,
        model,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text", text }],
      },
    });
  out({ type: "system", subtype: "init", session_id: `made-up-${process.pid}` });
  out({ type: "user", isReplay: true, uuid: said.uuid });
  say(`Working on: ${words}`);
  NodeFS.writeFileSync(`made-up-${process.pid}-${turn}.txt`, `${words}\n`);
  NodeChildProcess.execFileSync("git", ["add", "."]);
  NodeChildProcess.execFileSync("git", [
    "commit",
    "--quiet",
    "--message",
    `Made up: ${words.slice(0, 40)}`,
  ]);
  const end = () => {
    say("Finished.");
    out({ type: "result", is_error: false, result: "Finished." });
  };
  if (words.includes("slowly")) slow = setTimeout(end, 20_000);
  else end();
});
