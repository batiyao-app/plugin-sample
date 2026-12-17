#!/usr/bin/env node
// Runs a Batiyao AI plugin on a computer the way the app runs it on a phone,
// near enough to test with: the manifest's main rules, a sandbox with only
// what the spec gives (fetch to allowed_hosts, batiyao.plugin), and MCP
// messages one at a time.
//
//   node tools/simulate.mjs [plugin folder] [tool name] [JSON arguments]
//   node tools/simulate.mjs . wiki_summary '{"title":"Taj Mahal"}'
//
// Settings from user_config come from BATIYAO_PLUGIN_CONFIG (JSON).
// It is a helper, not the app: the app's checks are the ones that count.

import { readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import vm from "node:vm";

const dir = process.argv[2] ?? ".";
const toolName = process.argv[3];
const toolArgs = JSON.parse(process.argv[4] ?? "{}");

const LIMITS = { files: 20 << 20, entry: 5 << 20, call: 60_000, fetchAnswer: 50 << 20, fetchAtOnce: 6 };
const TYPES = [".js", ".mjs", ".wasm", ".json", ".txt", ".md", ".png"];

const fail = (why) => { console.error("Refused: " + why); process.exit(1); };
const m = JSON.parse(readFileSync(join(dir, "batiyao-plugin.json"), "utf8"));

if (m.batiyao_plugin !== "1.0") fail('batiyao_plugin must be "1.0"');
if (!/^[a-z0-9-]{3,40}$/.test(m.name ?? "")) fail("name: 3 to 40 lowercase letters, digits and -");
if (!m.display_name || m.display_name.length > 40) fail("display_name: 1 to 40 characters");
if (!m.description || m.description.length > 300) fail("description: 1 to 300 characters");
if (!/^https:\/\//.test(m.privacy_policy ?? "")) fail("privacy_policy: an https address");
if (!["4+", "9+", "13+", "18+"].includes(m.age_rating)) fail("age_rating: 4+, 9+, 13+ or 18+");
if (!Array.isArray(m.files) || !m.files.includes(m.entry_point)) fail("entry_point must be listed in files");
if (!Array.isArray(m.capabilities) || m.capabilities.length) fail("capabilities must be []");
const hosts = m.allowed_hosts ?? [];
if (hosts.length > 5) fail("allowed_hosts: at most 5");
for (const h of hosts) {
  const u = new URL(h);
  if (u.protocol !== "https:" || u.origin !== h) fail(`allowed_hosts: "${h}" is not an https origin`);
  if (/(^|\.)batiyao\.com$|^localhost$|^\d+\.\d+\.\d+\.\d+$|^\[/.test(u.hostname)) fail(`allowed_hosts: "${h}" isn't allowed`);
}
let total = 0;
for (const f of m.files) {
  if (!TYPES.includes(extname(f))) fail(`files: "${f}" isn't an allowed type`);
  total += statSync(join(dir, f)).size;
}
if (total > LIMITS.files) fail("files: more than 20 MB together");
if (statSync(join(dir, m.entry_point)).size > LIMITS.entry) fail("entry_point: more than 5 MB");

let inFlight = 0;
async function sandboxFetch(input, init = {}) {
  const url = new URL(String(input));
  if (!hosts.includes(url.origin)) throw new TypeError(`fetch refused: ${url.origin} is not in allowed_hosts`);
  if (inFlight >= LIMITS.fetchAtOnce) throw new TypeError("fetch refused: too many at once");
  inFlight++;
  try {
    let res = await fetch(url, { ...init, credentials: "omit", redirect: "manual" });
    // Like the app: each redirect is checked against allowed_hosts again.
    for (let hops = 0; res.status >= 300 && res.status < 400 && res.headers.get("location"); hops++) {
      const next = new URL(res.headers.get("location"), url);
      if (hops >= 5 || !hosts.includes(next.origin)) throw new TypeError(`fetch refused: redirect to ${next.origin}`);
      res = await fetch(next, { ...init, credentials: "omit", redirect: "manual" });
    }
    const body = await res.arrayBuffer();
    if (body.byteLength > LIMITS.fetchAnswer) throw new TypeError("fetch refused: answer over 50 MB");
    return new Response(body, { status: res.status, headers: res.headers });
  } finally {
    inFlight--;
  }
}

let handler = null;
const config = Object.freeze(JSON.parse(process.env.BATIYAO_PLUGIN_CONFIG ?? "{}"));
const sandbox = {
  batiyao: { plugin: { serve: (h) => { handler = h; }, config } },
  fetch: sandboxFetch,
  WebAssembly, TextEncoder, TextDecoder, URL, setTimeout, clearTimeout,
  crypto: { getRandomValues: (a) => crypto.getRandomValues(a) },
  console: { log: (...a) => console.log("[plugin log]", ...a) },
};
vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
vm.runInContext(readFileSync(join(dir, m.entry_point), "utf8"), sandbox, { filename: m.entry_point });
if (!handler) fail("the entry point never called batiyao.plugin.serve");

let nextId = 1;
async function send(method, params, notify = false) {
  const message = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: nextId++, method, params };
  const answer = await Promise.race([
    handler(structuredClone(message)),
    new Promise((_, no) => setTimeout(() => no(new Error(`${method}: no answer in 60 seconds`)), LIMITS.call).unref()),
  ]);
  if (notify) return null;
  if (answer?.id !== message.id) fail(`${method}: the answer's id doesn't match`);
  return answer;
}

const init = await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "batiyao-simulator", version: "1" } });
console.log("initialize →", JSON.stringify(init.result));
await send("notifications/initialized", undefined, true);
const list = await send("tools/list", {});
console.log("tools/list →", list.result.tools.map((t) => t.name).join(", "));
const declared = m.tools.map((t) => t.name).sort().join();
if (list.result.tools.map((t) => t.name).sort().join() !== declared) fail("tools/list doesn't match the manifest's tools");
if (toolName) {
  const call = await send("tools/call", { name: toolName, arguments: toolArgs });
  console.log("tools/call →", JSON.stringify(call.result ?? call.error, null, 2));
}
