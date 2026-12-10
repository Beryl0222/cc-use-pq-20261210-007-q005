import { parseArgs } from "node:util";
import { identifier, numericText } from "./custody/shape.js";
import { collect, issue, verify, type TaskInput } from "./dispatch/archive.js";
import { compare } from "./dispatch/compare.js";
import { signoff } from "./dispatch/signoff.js";
import { trace } from "./dispatch/trace.js";

const core = ["rules", "sources", "width", "sweep"];
const commands: Record<string, string[]> = {
  preview: [...core, "cutoff", "end"],
  issue: [...core, "cutoff", "end", "output"],
  verify: [...core, "report"],
  changes: ["before", "after"],
  trace: ["report", "sources", "ticket", "shift", "outlet", "serial", "tag", "bag"],
  signoff: ["report", "receipts", "output"],
};

const help = [
  "desk preview --rules FILE --sources FILE --cutoff MINUTE --end MINUTE [--width BYTES] [--sweep FILE]",
  "desk issue --rules FILE --sources FILE --cutoff MINUTE --end MINUTE --output FILE [--width BYTES] [--sweep FILE]",
  "desk verify --rules FILE --sources FILE --report FILE [--width BYTES] [--sweep FILE]",
  "desk changes --before FILE --after FILE",
  "desk trace --report FILE --sources FILE --ticket ID [--shift SHIFT] [--outlet OUTLET] [--serial SERIAL] [--tag HASH] [--bag BAGID]",
  "desk signoff --report FILE --receipts FILE [--output FILE]",
].join("\n");

function argumentsFor(command: string, args: string[]) {
  if (!Object.hasOwn(commands, command)) throw new Error("unknown command; see --help");
  const options = Object.fromEntries(commands[command].map(key => [key, { type: "string" as const }]));
  const result = parseArgs({ args, options, tokens: true, allowPositionals: false, strict: true });
  const once = new Set<string>();
  for (const token of result.tokens) {
    if (token.kind !== "option") continue;
    if (once.has(token.name)) throw new Error("repeated option --" + token.name);
    once.add(token.name);
  }
  return result.values;
}

function use(values: Record<string, string | undefined>, key: string) {
  const value = values[key];
  if (!value) throw new Error("missing --" + key);
  return value;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return help;
  const [name, ...rest] = args;
  const values = argumentsFor(name, rest);
  if (name === "changes") return compare(use(values, "before"), use(values, "after"));
  if (name === "trace") {
    return trace(use(values, "report"), use(values, "sources"), identifier(values.ticket, "ticket"), {
      ...(values.shift ? { shift: values.shift } : {}),
      ...(values.outlet ? { outlet: values.outlet } : {}),
      ...(values.serial ? { serial: values.serial } : {}),
      ...(values.tag ? { tag: values.tag } : {}),
      ...(values.bag ? { bagId: values.bag } : {}),
    });
  }
  if (name === "signoff") return signoff(use(values, "report"), use(values, "receipts"), values.output);
  const input: TaskInput = {
    rules: use(values, "rules"), source: use(values, "sources"),
    ...(values.sweep ? { sweep: values.sweep } : {}),
    width: numericText(values.width ?? "65536", "read width", 1, 1024 * 1024),
  };
  if (name === "verify") return verify(use(values, "report"), input);
  const cutoff = numericText(use(values, "cutoff"), "cutoff");
  const end = numericText(use(values, "end"), "horizon", cutoff);
  if (name === "preview") return collect(input, cutoff, end);
  const saved = await issue(input, cutoff, end, use(values, "output"));
  return { checksum: saved.checksum, tickets: saved.report.decisions.length, cutoff };
}

main(process.argv.slice(2)).then(value => {
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
