import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import languages from "../languages.json" with { type: "json" };
import { startFacilitator } from "./facilitator.js";

type Language = keyof typeof languages;
const cwd = fileURLToPath(new URL("..", import.meta.url));
const TIMEOUT_MS = 30_000;

const { values } = parseArgs({
  options: {
    client: { type: "string", default: "typescript" },
    gate: { type: "string", default: "typescript" },
  },
});

function commands(name: string) {
  const found = languages[name as Language];
  if (!found) throw new Error(`unknown language "${name}"`);
  return found;
}

const facilitator = await startFacilitator();
const [command = "", ...args] = commands(values.gate).serve;
const gate = spawn(command, [...args, "--facilitator", facilitator.url], {
  cwd,
  stdio: ["ignore", "pipe", "inherit"],
});
const lines = createInterface({ input: gate.stdout })[Symbol.asyncIterator]();

async function nextFromGate() {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out waiting for the gate")), TIMEOUT_MS);
  });
  try {
    const line = await Promise.race([lines.next(), timeout]);
    if (line.done) throw new Error("the gate exited early");
    return JSON.parse(line.value);
  } finally {
    clearTimeout(timer);
  }
}

async function payOnce(ready: Record<string, string>, method: string, path: string, body?: string) {
  const [bin = "", ...rest] = commands(values.client).pay;
  const { stdout } = await promisify(execFile)(
    bin,
    [
      ...rest,
      "--url",
      `${ready.url}${path}`,
      "--method",
      method,
      ...(body === undefined ? [] : ["--body", body]),
      "--key-id",
      ready.keyId ?? "",
      "--public-key",
      ready.publicKey ?? "",
    ],
    { cwd, timeout: TIMEOUT_MS },
  );
  const paid = JSON.parse(stdout.trim());
  const served = await nextFromGate();
  assert.equal(paid.status, 200);
  assert.deepEqual(paid.receipt, served.receipt, "client and gate receipts differ");
  return paid;
}

try {
  const ready = await nextFromGate();
  const quote = await payOnce(ready, "GET", "/quote");
  assert.deepEqual(JSON.parse(quote.body), { quote: "ok" });
  const first = await payOnce(ready, "POST", "/infer", "prompt a");
  const second = await payOnce(ready, "POST", "/infer", "prompt b");
  assert.equal(first.body, "prompt a");
  assert.equal(second.body, "prompt b");
  assert.notEqual(
    first.receipt.receipt.resource,
    second.receipt.receipt.resource,
    "receipts are not bound to the request body",
  );
  assert.equal(facilitator.settled.length, 3, "expected one settlement per paid request");
  console.log(`PASS ${values.client} client -> ${values.gate} gate (3 paid requests)`);
} finally {
  gate.kill();
  facilitator.close();
}
