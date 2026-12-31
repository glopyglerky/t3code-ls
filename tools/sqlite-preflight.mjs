// Only run against an independent, verified copy. Pipe directly to the Rust
// validator. A terminal or log must never receive application row contents.
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { sqlitePreflightLines } from "../apps/server/src/persistence/sqliteExport.mjs";

const [validator, source, ...options] = process.argv.slice(2);
if (!validator || !source || (options.length && (options.length !== 1 || options[0] !== "--tables")))
  throw new Error("Expected validator, recovery copy and optional --tables");
const child = spawn(validator, options, { stdio: ["pipe", "inherit", "inherit"] });
const exit = new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("Validation failed"))));
});
await Promise.all([pipeline(sqlitePreflightLines(source), child.stdin), exit]);
