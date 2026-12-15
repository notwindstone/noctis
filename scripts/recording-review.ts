import { SQL } from "bun";

import { reviewRecording, type Decision } from "../apps/server/src/catalog/recording-review";

const [action, ...args] = process.argv.slice(2);
const apply = args.at(-1) === "--apply";
if (apply) args.pop();
const [from, into, reason, ...songs] = args;
function parse(): Decision {
  if (action === "merge" && args.length === 3) return { action, from, into, reason };
  if (action === "split" && args.length >= 3)
    return { action, from, reason: into, songs: [reason, ...songs] };
  if (action === "undo" && args.length === 1) return { action, change: from };
  throw new Error(
    "Expected merge FROM INTO REASON, split FROM REASON SONG..., or undo CHANGE. Append --apply to commit.",
  );
}
const decision = parse();
if (!process.env.NOCTIS_DATABASE_URL) throw new Error("Set NOCTIS_DATABASE_URL explicitly");
const sql = new SQL(process.env.NOCTIS_DATABASE_URL);
try {
  const result = await reviewRecording(sql, decision, apply);
  console.log(JSON.stringify({ applied: apply, ...result }, null, 2));
} finally {
  await sql.close();
}
