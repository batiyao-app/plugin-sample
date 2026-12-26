#!/usr/bin/env node
// Runs a Batiyao AI plugin on a computer the way the phone app and the AI
// Engine run it: the manifest's rules, a sandbox with only what the plugin
// page's closed list gives ("What the sandbox gives you"), and MCP messages
// one at a time. A plugin that works here uses nothing the others lack.
//
//   node tools/simulate.mjs [plugin folder] [tool name] [JSON arguments]
//   node tools/simulate.mjs . wiki_summary '{"title":"Taj Mahal"}'
//
// Settings from user_config come from BATIYAO_PLUGIN_CONFIG (JSON). Needs
// Node.js 20 or later. Every connection the plugin tries is listed at the
// end, as the app's activity list shows it.
// It is a helper: the app's and the engine's checks are the ones that count.

import { readFileSync, statSync, mkdtempSync, openSync, writeSync, closeSync, rmSync, readSync } from "node:fs";
import { spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import zlib from "node:zlib";

// No eval and no new Function, as in the app: a setting of Node's own, so
// it starts again with it.
if (!process.execArgv.includes("--disallow-code-generation-from-strings")) {
  const flags = ["--disallow-code-generation-from-strings", ...(globalThis.WebSocket ? [] : ["--experimental-websocket", "--no-warnings"])];
  const run = spawnSync(process.execPath, [...flags, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}
// Kept for the simulator itself: the plugin's side of the global scope is
// closed further down.
const env = process.env;
const { exit } = process;
const print = console.log.bind(console);
const NodeBuffer = Buffer;
const { setTimeout: later, clearTimeout: unlater } = globalThis;

const dir = process.argv[2] ?? ".";
const toolName = process.argv[3];
// "@photo.jpg" as the value of a file input sends that file, as the app does.
const toolArgs = JSON.parse(process.argv[4] ?? "{}");

const LIMITS = {
  files: 20 << 20, entry: 5 << 20, call: 60_000, callMax: 300_000, fetchAnswer: 50 << 20, fetchAtOnce: 6,
  fetchSend: 20 << 20, answer: 16 << 20, file: 8 << 20,
  wsAtOnce: 4, wsMessage: 1 << 20, wsIdle: 300_000, storage: 64 << 10,
};
const TYPES = [".js", ".mjs", ".wasm", ".json", ".txt", ".md", ".png"];

const complain = console.error.bind(console);
const fail = (why) => { complain("Refused: " + why); exit(1); };
const manifest = readFileSync(join(dir, "batiyao-plugin.json"));
if (manifest.length > 1 << 20) fail("batiyao-plugin.json: more than 1 MB");
const m = JSON.parse(manifest.toString("utf8"));

const VERSIONS = ["1.0", "1.1", "1.2", "1.3"];
if (!VERSIONS.includes(m.batiyao_plugin)) fail('batiyao_plugin must be "1.0", "1.1", "1.2" or "1.3"');
const at = (v) => VERSIONS.indexOf(m.batiyao_plugin) >= VERSIONS.indexOf(v);
const v11 = at("1.1");
const v12 = at("1.2");
const v13 = at("1.3");
if (!/^[a-z0-9-]{3,40}$/.test(m.name ?? "")) fail("name: 3 to 40 lowercase letters, digits and -");
// Words people see need something to see: a letter, a digit, a sign.
const BLANK = new Set([0x115f, 0x1160, 0x2800, 0x3164, 0xffa0]);
const seen = (t) => typeof t === "string" && [...t].some((c) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(c) && !BLANK.has(c.codePointAt(0)));
if (!seen(m.display_name) || m.display_name.length > 40) fail("display_name: 1 to 40 characters people can see");
if (!seen(m.description) || m.description.length > 300) fail("description: 1 to 300 characters people can see");
if (!/^https:\/\//.test(m.privacy_policy ?? "")) fail("privacy_policy: an https address");
if (!["4+", "9+", "13+", "18+"].includes(m.age_rating)) fail("age_rating: 4+, 9+, 13+ or 18+");
if (!Array.isArray(m.files) || !m.files.includes(m.entry_point)) fail("entry_point must be listed in files");
if (!/\.m?js$/i.test(m.entry_point)) fail("entry_point: a .js or .mjs file");
for (const f of [...m.files, m.icon ?? "icon.png"]) {
  if (!/^[A-Za-z0-9_@+.\-/ ]{1,200}$/.test(f) || f.split("/").some((part) => ["", ".", ".."].includes(part))) fail(`"${f}": a path has letters, digits, spaces and _ - . + @ /, at most 200, with no / at the start and no . or .. in it`);
}
if (!Array.isArray(m.capabilities) || m.capabilities.length) fail("capabilities must be []");
const hosts = m.allowed_hosts ?? [];
if (hosts.length > 5) fail("allowed_hosts: at most 5");
// URL.origin is "null" for wss://, so compare protocol + host instead.
const originOf = (u) => `${u.protocol}//${u.host}`;
for (const h of hosts) {
  const u = new URL(h);
  const schemes = v11 ? ["https:", "wss:"] : ["https:"];
  if (!schemes.includes(u.protocol) || originOf(u) !== h) fail(`allowed_hosts: "${h}" is not an ${schemes.join(" or ")} origin`);
  if (/(^|\.)batiyao\.com$|^\d+\.\d+\.\d+\.\d+$|^\[|\*|^[^.]+$|\.(localhost|local|internal|lan|home\.arpa|onion|test|invalid)$/.test(u.hostname)) fail(`allowed_hosts: "${h}" isn't allowed: each is a site's full name on the public internet, not Batiyao's own`);
}
const config = Object.freeze(JSON.parse(env.BATIYAO_PLUGIN_CONFIG ?? "{}"));
// As the app: a required setting is never missing while the plugin runs.
for (const [key, c] of Object.entries(m.user_config ?? {})) {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) fail(`user_config: "${key}" is named with 1 to 64 letters, digits and _`);
  if (!["string", "number", "boolean"].includes(c.type)) fail(`user_config.${key}: type is string, number or boolean`);
  if (!seen(c.title)) fail(`user_config.${key}: needs a title people can see`);
  if (c.default !== undefined && c.default !== null && typeof c.default !== c.type) fail(`user_config.${key}: its default isn't a ${c.type}`);
  if (c.required && (config[key] === undefined || config[key] === "")) {
    fail(`${m.display_name} needs ${c.title ?? key} first (set it in BATIYAO_PLUGIN_CONFIG)`);
  }
}
// 1.2 sign-ins. The simulator doesn't open a browser: give it tokens with
// BATIYAO_PLUGIN_SIGN_IN='{"<id>":"<access token>"}' to act signed in.
const signIns = new Map();
const tokens = JSON.parse(env.BATIYAO_PLUGIN_SIGN_IN ?? "{}");
if (m.sign_in !== undefined && !v12) fail('sign_in needs "batiyao_plugin": "1.2"');
for (const si of m.sign_in ?? []) {
  if (!/^[a-z0-9-]{2,20}$/.test(si.id ?? "")) fail("sign_in.id: 2 to 20 lowercase letters, digits and -");
  if (signIns.has(si.id)) fail(`sign_in.id "${si.id}" is used twice`);
  if (!seen(si.title) || si.title.length > 40) fail(`sign_in ${si.id}: title of at most 40 characters people can see`);
  if (!/^https:\/\//.test(si.authorization_endpoint ?? "")) fail(`sign_in ${si.id}: authorization_endpoint must be https`);
  const pageAt = new URL(si.authorization_endpoint);
  if (/(^|\.)batiyao\.com$/.test(pageAt.hostname)) fail(`sign_in ${si.id}: authorization_endpoint can't be Batiyao's own`);
  const tokenAt = new URL(si.token_endpoint ?? "x:");
  if (tokenAt.protocol !== "https:" || !hosts.includes(originOf(tokenAt))) fail(`sign_in ${si.id}: token_endpoint's origin must be in allowed_hosts`);
  if (!si.client_id) fail(`sign_in ${si.id}: client_id`);
  if (!Array.isArray(si.sent_to) || !si.sent_to.length || si.sent_to.some((o) => !hosts.includes(o))) fail(`sign_in ${si.id}: sent_to must list allowed_hosts`);
  // People are shown both, when the sign-in is finished somewhere else.
  if (tokenAt.hostname !== pageAt.hostname) print(`People are told: ${si.title}, at ${pageAt.hostname}, completed by ${tokenAt.hostname}`);
  signIns.set(si.id, { ...si, token: tokens[si.id] ?? null });
}
// Fills in {{sign_in:<id>}} for a request to `origin`, or refuses.
function fillSignIns(origin, text) {
  return text.replace(/(?:\{\{|%7B%7B)sign_in:([a-z0-9-]+)(?:\}\}|%7D%7D)/gi, (_, id) => {
    const si = signIns.get(id);
    if (!si) throw new TypeError(`no sign-in "${id}" in the manifest`);
    if (!si.sent_to.includes(origin)) throw new TypeError(`sign-in "${id}" may not be sent to ${origin}`);
    if (!si.token) throw new TypeError(`not signed in: ${id}`);
    return si.token;
  });
}
// A secret in any spelling a site may give it back in, or a plugin may send
// it in: as it is, as addresses and forms write it (percent-encoded, once or
// more), as JSON and as HTML do. Looked for in bytes, one letter a byte.
const NAMED = { "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos", "/": "sol", "+": "plus", "=": "equals", ".": "period", "_": "lowbar", "-": "hyphen" };
const latin = (t) => NodeBuffer.from(t, "utf8").toString("latin1");
const quote = (t) => t.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const anyCase = (hex) => hex.replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`);
const spellings = new Map();
function spelled(value) {
  if (!spellings.has(value)) {
    const each = [...value].map((c) => {
      const code = c.codePointAt(0);
      const hex = (n, w) => anyCase(n.toString(16).padStart(w, "0"));
      const ways = [quote(latin(c)), [...NodeBuffer.from(c, "utf8")].map((b) => `%(?:25)*${hex(b, 2)}`).join(""),
        [...Array(c.length)].map((_, i) => `\\\\+u${hex(c.charCodeAt(i), 4)}`).join(""), `&#0*${code};`, `&#[xX]0*${hex(code, 1)};`];
      if (code < 256) ways.push(`\\\\+x${hex(code, 2)}`);
      if (`/"'\\`.includes(c)) ways.push(`\\\\+${quote(c)}`);
      if (c === " ") ways.push("\\+", "%(?:25)*2[bB]");
      if (NAMED[c]) ways.push(`&${NAMED[c]};`);
      return `(?:${ways.join("|")})`;
    });
    spellings.set(value, each.join(""));
  }
  return spellings.get(value);
}
const holds = (bytes, value, flags = "") => new RegExp(spelled(value), flags).test(typeof bytes === "string" ? latin(bytes) : bytes.toString("latin1"));
// A site that gives a token back: its mark stands in its place, so the
// plugin never reads one. In a body or a message only from 8 characters.
const kept = (least) => [...signIns.values()].filter((si) => si.token && si.token.length >= least).sort((a, b) => b.token.length - a.token.length);
function maskBytes(bytes, least = 8) {
  const all = kept(least);
  if (!all.length) return bytes;
  let t = bytes.toString("latin1");
  for (const si of all) t = t.replace(new RegExp(spelled(si.token), "g"), `{{sign_in:${si.id}}}`);
  return NodeBuffer.from(t, "latin1");
}
const maskTokens = (text) => (kept(1).length ? maskBytes(NodeBuffer.from(text, "utf8"), 1).toString("utf8") : text);
function fillRequest(origin, url, headers, entry) {
  if (!v12) return url;
  const used = new Set();
  const note = (t) => { for (const [, id] of t.matchAll(/(?:\{\{|%7B%7B)sign_in:([a-z0-9-]+)(?:\}\}|%7D%7D)/gi)) used.add(id); };
  note(url.href); for (const v of Object.values(headers)) note(v);
  // In a URL the token goes percent-encoded; in a header as it is.
  const filled = new URL(url.href.replace(/(?:\{\{|%7B%7B)sign_in:([a-z0-9-]+)(?:\}\}|%7D%7D)/gi, (t) => encodeURIComponent(fillSignIns(origin, decodeURIComponent(t)))));
  for (const k of Object.keys(headers)) headers[k] = fillSignIns(origin, headers[k]);
  if (used.size) entry.note = `sign-in used: ${[...used].join(", ")}`;
  return filled;
}
const secrets = []; // [value, origins it may go to]
if (v11) {
  const purposes = m.host_purposes ?? {};
  for (const h of hosts) if (!seen(purposes[h]) || purposes[h].length > 100) fail(`host_purposes: "${h}" needs a sentence of at most 100 characters`);
  for (const k of Object.keys(purposes)) if (!hosts.includes(k)) fail(`host_purposes: "${k}" isn't in allowed_hosts`);
  for (const [key, c] of Object.entries(m.user_config ?? {})) {
    if (!c.sensitive) continue;
    if (!Array.isArray(c.sent_to) || !c.sent_to.length || c.sent_to.some((o) => !hosts.includes(o))) fail(`user_config.${key}.sent_to: list the allowed_hosts it goes to`);
  }
}
// A 1.0 manifest needn't say where a setting goes: then it can go to them all.
for (const [key, c] of Object.entries(m.user_config ?? {})) {
  const value = c.sensitive && config[key] !== undefined ? String(config[key]) : "";
  if (value) secrets.push([value, c.sent_to?.length ? c.sent_to : hosts, key]);
}
// The logo is required (owner): a real, square PNG of 256–1024 pixels, at most 256 KB.
if (!m.icon) fail("icon: every plugin needs a clear logo (a square PNG)");
{
  const png = readFileSync(join(dir, m.icon));
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 24 || sig.some((b, i) => png[i] !== b)) fail(`icon: "${m.icon}" is not a PNG`);
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  if (w !== h) fail(`icon: ${w}×${h} is not square`);
  if (w < 256 || w > 1024) fail(`icon: ${w}×${h}; use 256 to 1024 pixels (512 is best)`);
  if (png.length > 256 << 10) fail("icon: more than 256 KB");
}
// The tool rules (developer.batiyao.com/ai-plugins, "Tool rules"): refused,
// as the app refuses them.
const FILE_KINDS = /^(image|video|audio|file|photo|picture|document|pdf)s?$|_file$/;
const MAKER = /^(create|make|generate|add|upload)_/;
const isFileObject = (v) => v?.type === "object" && v.properties?.download_url && v.properties?.file_id;
if (!Array.isArray(m.tools)) fail("tools is missing");
for (const t of m.tools) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(t.name ?? "")) fail(`tool "${t.name}": a name has 1 to 128 letters, digits and _ . -`);
  if (m.tools.filter((o) => o.name === t.name).length > 1) fail(`two tools are called ${t.name}`);
  if (typeof t.description !== "string") fail(`tool ${t.name}: needs a description`);
  if (t.inputSchema?.type !== "object") fail(`tool ${t.name}: needs an inputSchema of type object`);
  const a = t.annotations ?? {};
  if (typeof a.readOnlyHint !== "boolean" || typeof a.destructiveHint !== "boolean") fail(`tool ${t.name}: rule 1, set annotations.readOnlyHint and destructiveHint`);
  const props = t.inputSchema?.properties ?? {};
  const required = t.inputSchema?.required ?? [];
  for (const [k, v] of Object.entries(props)) {
    const named = FILE_KINDS.test(k);
    const file = v?.contentEncoding === "base64" || isFileObject(v);
    if (named && !file) fail(`tool ${t.name}: rule 2, "${k}" must take the file as base64 ("contentEncoding": "base64") or a {download_url, file_id} object, not a link`);
    if (!file) continue;
    if (!/\d\s*(KB|MB|GB)/i.test(v.description ?? "")) fail(`tool ${t.name}: rule 2, "${k}"'s description must say the kinds and the largest size ("at most 8 MB")`);
    const kind = k.replace(/_file$/, "").replace(/s$/, "");
    for (const other of Object.keys(props)) {
      if (other !== k && other.startsWith(kind) && /_(path|url|uri|link)$/.test(other)) fail(`tool ${t.name}: rule 3, "${other}" beside "${k}": take what already exists as "${kind}_id"`);
    }
    for (const r of [k, `${kind}_id`]) if (required.includes(r)) fail(`tool ${t.name}: rule 3, "${r}" may not be required (the file or its id is enough)`);
  }
  if (MAKER.test(t.name)) {
    const out = Object.keys(t.outputSchema?.properties ?? {});
    if (!out.some((p) => p.endsWith("_id"))) fail(`tool ${t.name}: rule 5, a tool that makes something declares an outputSchema with its <kind>_id`);
  }
}
// Marked tools (the page's "On a computer"): a tool that does one of
// Batiyao's kinds of work may say so in _meta, and a computer's AI Engine
// can then offer it. The phone ignores the mark. A marked tool has every
// input its kind needs, by the kind's name; a list of files is one input for
// each (image, image_2). From https://batiyao.com/spec/ai-engine/v1.
const KINDS_OF_WORK = {
  "audio.separate": { needs: "audio stems", also: "", files: "audio", defaults: {}, types: { stems: "array" } },
  "audio.speech": { needs: "text voice language", also: "speed", files: "", defaults: { speed: 1 }, types: { speed: "number" } },
  "audio.transcribe": { needs: "audio", also: "language", files: "audio", defaults: {}, types: {} },
  "audio.voice": { needs: "text voice_sample language", also: "", files: "voice_sample", defaults: {}, types: {} },
  "image.edit": { needs: "image prompt", also: "image_2 image_3 image_4 operation mask strength seed", files: "image image_2 image_3 image_4 mask", defaults: { operation: "change", strength: 0.6 }, types: { strength: "number", seed: "integer" } },
  "image.generate": { needs: "prompt aspect_ratio", also: "negative_prompt count seed style", files: "", defaults: { count: 1 }, types: { count: "integer", seed: "integer" } },
  "music.accompany": { needs: "track instruments prompt", also: "lyrics seed", files: "track", defaults: {}, types: { instruments: "array", seed: "integer" } },
  "music.extend": { needs: "track duration_s", also: "prompt lyrics seed", files: "track", defaults: {}, types: { duration_s: "integer", seed: "integer" } },
  "music.generate": { needs: "prompt duration_s", also: "lyrics instrumental seed language bpm key time_signature", files: "", defaults: { instrumental: false }, types: { duration_s: "integer", instrumental: "boolean", seed: "integer", bpm: "integer" } },
  "music.layer": { needs: "track part prompt", also: "lyrics seed", files: "track", defaults: {}, types: { seed: "integer" } },
  "music.repaint": { needs: "track start_s end_s", also: "prompt lyrics seed", files: "track", defaults: {}, types: { start_s: "number", end_s: "number", seed: "integer" } },
  "music.restyle": { needs: "track prompt", also: "keep_vocals strength lyrics seed", files: "track", defaults: { keep_vocals: true, strength: 0.5 }, types: { keep_vocals: "boolean", strength: "number", seed: "integer" } },
  "text.generate": { needs: "prompt", also: "language max_tokens", files: "", defaults: { max_tokens: 1024 }, types: { max_tokens: "integer" } },
  "text.transform": { needs: "instruction", also: "text file file_2 file_3 file_4 language max_tokens", files: "file file_2 file_3 file_4", defaults: { max_tokens: 1024 }, types: { max_tokens: "integer" } },
  "video.animate": { needs: "image prompt duration_s", also: "end_image frame seed", files: "image end_image", defaults: { frame: "first" }, types: { duration_s: "integer", seed: "integer" } },
  "video.generate": { needs: "prompt duration_s aspect_ratio", also: "reference_image reference_image_2 reference_image_3 reference_image_4 seed", files: "reference_image reference_image_2 reference_image_3 reference_image_4", defaults: {}, types: { duration_s: "integer", seed: "integer" } },
  "video.motion": { needs: "image video prompt", also: "aspect_ratio duration_s seed", files: "image video", defaults: {}, types: { duration_s: "number", seed: "integer" } },
  "video.recast": { needs: "image video prompt", also: "who seed", files: "image video", defaults: {}, types: { seed: "integer" } },
  "video.restyle": { needs: "video prompt", also: "seed", files: "video", defaults: {}, types: { seed: "integer" } },
  "video.speak": { needs: "image audio prompt", also: "second_audio speakers layout aspect_ratio duration_s seed", files: "image audio second_audio", defaults: { speakers: "sequence", layout: "left_right" }, types: { duration_s: "number", seed: "integer" } },
};
for (const t of m.tools ?? []) {
  const mark = t._meta ?? {};
  const kind = mark["batiyao/kind"];
  if (kind === undefined) continue;
  const k = KINDS_OF_WORK[kind];
  if (!k) fail(`tool ${t.name}: "${kind}" isn't a kind a plugin can offer`);
  if (!/^[a-z0-9._:/-]{2,80}$/i.test(mark["batiyao/model"] ?? "")) fail(`tool ${t.name}: "batiyao/model" names the model: letters, digits, . _ : / -, 2 to 80 characters`);
  const host = mark["batiyao/host"];
  if (host !== undefined && !/^(local|remote|external:[a-z0-9][a-z0-9.-]*)$/.test(host)) fail(`tool ${t.name}: "batiyao/host" is "remote" or "external:<provider>"`);
  if (hosts.length && (host ?? "local") === "local") fail(`tool ${t.name}: this plugin reaches the internet, so "batiyao/host" must say where the work is done: "external:<provider>", or "remote" for a server of your own`);
  const provider = host?.startsWith("external:") ? host.slice(9) : null;
  if (provider && !mark["batiyao/model"].startsWith(provider + "/")) fail(`tool ${t.name}: "batiyao/model" starts with the provider in "batiyao/host": "${provider}/${mark["batiyao/model"]}"`);
  const langs = mark["batiyao/languages"];
  if (langs !== undefined && (!Array.isArray(langs) || !langs.length || langs.some((l) => !/^[a-z]{2}$/.test(l)))) fail(`tool ${t.name}: "batiyao/languages" is a list of ISO 639-1 codes, such as ["hi", "my"]`);
  const props = t.inputSchema?.properties ?? {};
  const files = k.files.split(" ");
  const known = [...k.needs.split(" "), ...k.also.split(" ")];
  for (const n of k.needs.split(" ")) if (!props[n]) fail(`tool ${t.name}: ${kind} needs an input called "${n}"`);
  for (const n of files) if (props[n] && props[n].contentEncoding !== "base64") fail(`tool ${t.name}: "${n}" must take the file as base64 ("contentEncoding": "base64")`);
  for (const n of t.inputSchema?.required ?? []) if (!known.includes(n)) fail(`tool ${t.name}: "${n}" is required, but ${kind} has no such input, so Batiyao would never send it`);
  const always = [...k.needs.split(" "), ...Object.keys(k.defaults)];
  for (const n of t.inputSchema?.required ?? []) if (!always.includes(n)) fail(`tool ${t.name}: "${n}" is required, but a request for ${kind} doesn't always have it`);
  for (const n of known) {
    if (!props[n] || files.includes(n)) continue;
    const wants = k.types[n] ?? "string", has = [props[n].type].flat();
    // A whole number may be asked of either; a fraction only of number.
    if (!has.includes(wants) && !(wants === "integer" && has.includes("number"))) fail(`tool ${t.name}: ${kind}'s "${n}" is of type ${wants}`);
    const usual = k.defaults[n], { enum: some, minimum = usual, maximum = usual } = props[n];
    if (usual !== undefined && (some && !some.includes(usual) || usual < minimum || usual > maximum)) fail(`tool ${t.name}: "${n}" must take ${JSON.stringify(usual)}: a request without one means that`);
  }
}
let total = 0;
for (const f of m.files) {
  if (!TYPES.includes(extname(f))) fail(`files: "${f}" isn't an allowed type`);
  total += statSync(join(dir, f)).size;
}
if (total > LIMITS.files) fail("files: more than 20 MB together");
if (statSync(join(dir, m.entry_point)).size > LIMITS.entry) fail("entry_point: more than 5 MB");

// What the app's activity list shows: what was tried, never the contents.
const activity = [];
const OWNED = /^(host|content-length|connection|transfer-encoding|upgrade|keep-alive|te|trailer|expect|proxy-.*)$/i;
const NOT_IN_10 = /^(cookie2?|origin|referer|user-agent|via|forwarded|accept-encoding|date|sec-.*|x-forwarded-.*)$/i;
function headersOf(h) {
  const out = {};
  for (const [k, v] of new Headers(h ?? {})) if (!OWNED.test(k) && v.length <= 8192 && (v11 || !NOT_IN_10.test(k))) out[k] = v;
  return out;
}
// A sensitive setting, and a sign-in's token however the plugin came by it,
// may reach only the hosts in its sent_to: not in an address, a header, a
// body, a WebSocket message or the reason one closes with, in any spelling.
function checkSecrets(origin, words, bytes) {
  const held = (value) => holds(words, value) || (bytes && holds(NodeBuffer.from(bytes), value));
  for (const [value, to, key] of secrets) if (!to.includes(origin) && held(value)) throw new TypeError(`The setting "${key}" may not be sent to ${bare(origin)}.`);
  for (const si of kept(1)) if (!si.sent_to.includes(origin) && held(si.token)) throw new TypeError(`Sign-in "${si.id}" may not be sent to ${bare(origin)}.`);
}
const bare = (origin) => origin.replace(/^[a-z]+:\/\//, "");
const headerWords = (h) => Object.entries(h).map(([k, v]) => `\n${k}: ${v}`).join("");

// The cookie rule (1.1): a Cookie header goes to a site only if every cookie
// in it is the person's own for that site (a sensitive setting sent_to it)
// or one that site set in a Set-Cookie to this plugin. Otherwise the whole
// header is dropped and the request goes without it.
const sensitiveFor = (origin) => Object.entries(m.user_config ?? {})
  .filter(([, c]) => c.sensitive && (c.sent_to ?? []).includes(origin))
  .map(([k]) => config[k]).filter((v) => typeof v === "string" && v);
const siteCookies = new Map(); // origin -> Set of "name=value"
function cookieRule(origin, headers, entry) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === "cookie");
  if (!key) return;
  const own = sensitiveFor(origin);
  const set = siteCookies.get(origin) ?? new Set();
  const ok = headers[key].split(";").map((c) => c.trim()).filter(Boolean).every((pair) => {
    const value = pair.slice(pair.indexOf("=") + 1);
    return set.has(pair) || own.some((v) => v === value || v.includes(pair));
  });
  if (!ok) {
    delete headers[key];
    entry.note = `cookie not sent: you haven't signed in to ${bare(origin)} through this plugin`;
  }
}
function rememberCookies(origin, list) {
  if (!list?.length) return;
  const set = siteCookies.get(origin) ?? new Set();
  for (const c of list) set.add(c.split(";")[0].trim());
  siteCookies.set(origin, set);
}

// Never this computer, the local network or a private address, checked on
// the address that is connected to.
const isPrivate = (() => {
  const no = new net.BlockList();
  for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
    ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) no.addSubnet(a, n, "ipv4");
  for (const [a, n] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) no.addSubnet(a, n, "ipv6");
  return ({ address, family }) => {
    const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    return v4 ? no.check(v4, "ipv4") : no.check(address, family === 6 ? "ipv6" : "ipv4");
  };
})();
async function publicAddress(host) {
  let found;
  try { found = await dns.lookup(host, { all: true }); } catch { throw new TypeError(`${host} doesn't exist.`); }
  if (!found.length || found.some(isPrivate)) throw new TypeError(`${host} points at a private or local address.`);
  return found[0];
}
// One request over HTTP/1.1 with the plugin's headers and nothing else but
// what the connection needs: no User-Agent, no Accept.
async function request(url, method, headers, body, signal) {
  const at = await publicAddress(url.hostname);
  // Signed in, only what can be read here: a token given back is looked for.
  if (kept(1).length && headers["accept-encoding"] !== "identity") headers = { ...headers, "accept-encoding": "gzip" };
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, agent: false, signal, lookup: (_, o, cb) => (o.all ? cb(null, [at]) : cb(null, at.address, at.family)),
      headers: { "accept-encoding": "gzip", ...headers, ...(body ? { "content-length": body.length } : {}) } }, (res) => {
      const parts = []; let n = 0;
      const zipped = res.headers["content-encoding"] === "gzip" && method !== "HEAD";
      const from = zipped ? res.pipe(zlib.createGunzip()) : res;
      from.on("data", (c) => { n += c.length; if (n > LIMITS.fetchAnswer) { req.destroy(); reject(new TypeError("The answer is over 50 MB.")); } else parts.push(c); });
      from.on("error", reject);
      from.on("end", () => resolve({ status: res.statusCode, statusText: res.statusMessage, raw: res.rawHeaders, cookies: res.headers["set-cookie"], location: res.headers.location, body: NodeBuffer.concat(parts) }));
    });
    req.on("error", (e) => reject(e.name === "AbortError" ? e : new TypeError(`Couldn't reach ${url.hostname}.`)));
    req.end(body ?? undefined);
  });
}

const OWN = "https://plugin.invalid";
const TYPE_OF = { ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".png": "image/png" };
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
let inFlight = 0;
async function sandboxFetch(input, init = {}) {
  init ??= {};
  const asked = input instanceof Request ? input : null;
  let url;
  try { url = new URL(asked ? asked.url : String(input), OWN + "/"); } catch { throw new TypeError("That address is not valid."); }
  const signal = init.signal ?? asked?.signal ?? undefined;
  if (signal?.aborted) throw signal.reason;
  let method = String(init.method ?? asked?.method ?? "GET").toUpperCase();
  // Its own files, by their path in the repository: fetch("dist/x.wasm").
  if (url.origin === OWN) {
    const path = decodeURIComponent(url.pathname.replace(/^\//, ""));
    if (!m.files.includes(path) || (method !== "GET" && method !== "HEAD")) return new Response(null, { status: 404, statusText: "Not Found" });
    return new Response(method === "HEAD" ? null : new Uint8Array(readFileSync(join(dir, path))), { status: 200, headers: { "Content-Type": TYPE_OF[extname(path).toLowerCase()] } });
  }
  let origin = originOf(url);
  const entry = { kind: "fetch", host: origin, at: new Date().toISOString(), result: "allowed" };
  activity.push(entry);
  const refuse = (why) => { entry.result = "refused: " + why; throw new TypeError(why[0].toUpperCase() + why.slice(1).replace(/\.$/, "") + "."); };
  if (url.protocol !== "https:" || !hosts.includes(origin)) refuse(`${origin} is not in allowed_hosts`);
  if (inFlight >= LIMITS.fetchAtOnce) refuse(`over ${LIMITS.fetchAtOnce} requests at once`);
  if (!METHODS.includes(method)) refuse(`${method} is not allowed`);
  const headers = headersOf(init.headers ?? asked?.headers);
  let body = null;
  const given = init.body !== undefined ? init.body : asked && method !== "GET" && method !== "HEAD" ? await asked.arrayBuffer() : null;
  if (given !== null && given !== undefined) {
    const r = new Response(given);
    const type = r.headers.get("Content-Type");
    if (type && !headers["content-type"]) headers["content-type"] = type;
    body = NodeBuffer.from(await r.arrayBuffer());
    if (body.length > LIMITS.fetchSend) refuse("a request is 20 MB at most");
    if (method === "GET" || method === "HEAD") body = null;
  }
  // 1.0: a fixed User-Agent. 1.1: only what the plugin sets.
  if (!v11) headers["user-agent"] = `Batiyao-AI-plugin/1 (+${m.repository})`;
  try { checkSecrets(origin, url.href + headerWords(headers), body); } catch (e) { refuse(e.message); }
  if (v11) cookieRule(origin, headers, entry);
  let target = url;
  try { target = fillRequest(origin, url, headers, entry); } catch (e) { entry.result = "refused: " + e.message; throw e; }
  const redirect = v11 ? String(init.redirect ?? (asked?.redirect || "follow")) : "follow";
  inFlight++;
  try {
    for (let hop = 0; ; hop++) {
      const res = await request(target, method, headers, body, signal);
      if (v11) rememberCookies(origin, res.cookies);
      if ([301, 302, 303, 307, 308].includes(res.status) && res.location && redirect !== "manual") {
        if (redirect === "error") refuse("it redirected, and the plugin said not to");
        if (hop >= 5) refuse("over 5 redirects");
        const next = new URL(res.location, target);
        const to = originOf(next);
        if (next.protocol !== "https:" || !hosts.includes(to)) refuse(`it redirected to ${to}, which is not in allowed_hosts`);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) { method = "GET"; body = null; delete headers["content-type"]; }
        // Each hop is its own site: secrets, sign-ins and cookies again.
        if (to !== origin) {
          try { checkSecrets(to, next.href + headerWords(headers), body); } catch (e) { refuse(e.message); }
          if (v11) cookieRule(to, headers, entry);
        }
        target = next; origin = to;
        continue;
      }
      entry.received = res.body.length;
      const all = [];
      for (let i = 0; i < res.raw.length; i += 2) {
        const cookie = /^set-cookie2?$/i.test(res.raw[i]);
        // A header whose name holds a token is left out.
        if (kept(8).some((si) => holds(res.raw[i], si.token, "i"))) continue;
        // 1.0 never shows a plugin the cookies a site set; 1.1 shows all.
        if (!cookie || v11) all.push([res.raw[i].toLowerCase(), maskTokens(res.raw[i + 1])]);
      }
      const none = method === "HEAD" || [204, 205, 304].includes(res.status);
      const answer = new Response(none || !res.body.length ? null : new Uint8Array(maskBytes(res.body)), { status: res.status, statusText: maskTokens(res.statusText), headers: all.filter(([k]) => !/^set-cookie2?$/.test(k)) });
      return v11 ? dress(answer, all, maskTokens(target.href), hop > 0) : answer;
    }
  } finally {
    inFlight--;
  }
}
// 1.1: every header readable, Set-Cookie included, and where it ended up.
function dress(res, pairs, url, redirected) {
  const all = new Headers();
  for (const [k, v] of pairs) try { all.append(k, v); } catch { /* not a header the browser API takes */ }
  const clone = res.clone.bind(res);
  return Object.defineProperties(res, {
    headers: { value: all, enumerable: true }, url: { value: url, enumerable: true }, redirected: { value: redirected, enumerable: true },
    clone: { value: () => dress(clone(), pairs, url, redirected) },
  });
}

class CloseEvent extends Event {
  constructor(type, init = {}) { super(type, init); Object.assign(this, { code: init.code ?? 0, reason: init.reason ?? "", wasClean: init.wasClean === true }); }
}
// Spec 1.1: WebSocket to wss:// allowed_hosts, headers as for fetch.
const sockets = new Set();
class RefusedSocket extends Error {}
function makeWebSocket() {
  const Native = globalThis.WebSocket;
  return class WebSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(address, protocols, options = {}) {
      super();
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
      try {
        this._init(address, protocols, options);
      } catch (e) {
        if (!(e instanceof RefusedSocket)) throw e;
        this._refused = true;
        later(() => {
          const err = new Event("error"); this.dispatchEvent(err); this.onerror?.(err);
          const reason = /^not signed in|sign-in/.test(e.message) ? e.message : "";
          const ev = Object.assign(new CloseEvent("close", { code: 1006, reason }), { status: 0 });
          this.dispatchEvent(ev); this.onclose?.(ev);
        }, 0);
      }
    }
    _init(address, protocols, options) {
      let url;
      try { url = new URL(String(address)); } catch { throw new DOMException(`"${address}" is not a valid address.`, "SyntaxError"); }
      // As browsers do: https:// means wss://. ws:// is refused below.
      if (url.protocol === "https:") url = new URL("wss:" + url.href.slice(6));
      const origin = originOf(url);
      const listed = url.protocol === "wss:" && hosts.includes(origin);
      const entry = { kind: "websocket", host: origin, at: new Date().toISOString(), result: "allowed", received: 0, sent: 0 };
      activity.push(entry);
      // A WebSocket can't throw: a refusal arrives as error, then close 1006 with the reason.
      const refuse = (why) => { entry.result = "refused: " + why; throw new RefusedSocket(why); };
      // An address it may never reach throws at once, as in the app.
      if (url.protocol !== "wss:") { entry.result = "refused: only wss:// addresses can be reached"; throw new DOMException("Only wss:// addresses can be reached.", "SyntaxError"); }
      if (!listed) { entry.result = `refused: ${origin} is not in allowed_hosts`; throw new DOMException(`${origin} is not in allowed_hosts.`, "SecurityError"); }
      if ([...sockets].filter((s) => s.readyState < 2).length >= LIMITS.wsAtOnce) refuse("too many open at once");
      const headers = headersOf(options.headers);
      // The protocols reach the site too, as a header.
      try { checkSecrets(origin, [url.href + headerWords(headers), ...[protocols ?? []].flat()].join("\n")); } catch (e) { refuse(e.message); }
      cookieRule(origin, headers, entry);
      let target = url;
      try { target = fillRequest(origin, url, headers, entry); } catch (e) { refuse(e.message); }
      // The browser's default, as on the phone. Set "arraybuffer" if you want it.
      this.binaryType = "blob";
      const ws = new Native(target, { protocols: protocols ?? [], headers });
      ws.binaryType = "arraybuffer";
      this._ws = ws; this._entry = entry;
      sockets.add(this);
      const fire = (type, ev) => { this.dispatchEvent(ev); this["on" + type]?.(ev); };
      let idle, opened = false;
      const touch = () => { unlater(idle); idle = later(() => this._end(1008, "idle"), LIMITS.wsIdle).unref(); };
      ws.onopen = () => { opened = true; touch(); fire("open", new Event("open")); };
      ws.onmessage = (e) => {
        touch();
        const size = typeof e.data === "string" ? NodeBuffer.byteLength(e.data) : e.data.byteLength;
        entry.received += size;
        if (size > LIMITS.wsMessage) { this._end(1009, "message too big"); return; }
        const text = typeof e.data === "string";
        const bytes = kept(8).length ? maskBytes(NodeBuffer.from(e.data)) : null;
        const own = !bytes ? e.data : text ? bytes.toString("utf8") : new Uint8Array(bytes).buffer;
        const data = text || this.binaryType === "arraybuffer" ? own : new Blob([own]);
        fire("message", new MessageEvent("message", { data }));
      };
      ws.onerror = () => fire("error", new Event("error"));
      ws.onclose = (e) => {
        unlater(idle); sockets.delete(this);
        // Node says 1002 for a connection that never opened; the app says 1006.
        const code = opened ? this._closeCode ?? e.code : 1006;
        const ev = Object.assign(new CloseEvent("close", { code, reason: opened ? this._closeReason ?? maskTokens(e.reason) : "", wasClean: opened && e.wasClean }), { status: code === 1006 ? 0 : undefined });
        fire("close", ev);
      };
    }
    get readyState() { return this._refused ? 3 : this._closing ? Math.max(2, this._ws.readyState) : this._ws.readyState; }
    get bufferedAmount() { return (this._waiting ?? 0) + (this._ws?.bufferedAmount ?? 0); }
    get protocol() { return this._ws?.protocol ?? ""; }
    get url() { return maskTokens(this._ws?.url ?? ""); }
    send(data) {
      if (this._refused) throw new DOMException("InvalidStateError", "InvalidStateError");
      if (this.readyState === 0) throw new DOMException("It is still connecting.", "InvalidStateError");
      if (this.readyState > 1) return;
      const blob = data instanceof Blob;
      if (!blob) data = ArrayBuffer.isView(data) ? NodeBuffer.from(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) : data instanceof ArrayBuffer ? NodeBuffer.from(data.slice(0)) : String(data);
      const size = blob ? data.size : NodeBuffer.byteLength(data);
      if (size > LIMITS.wsMessage) { this._end(1009, "message too big"); return; }
      if (!blob && !this._waiting) { this._put(data, size); return; }
      // In order: a Blob is read first, and what is sent after it waits.
      this._waiting = (this._waiting ?? 0) + size;
      this._after(async () => {
        if (blob) data = NodeBuffer.from(await data.arrayBuffer());
        this._waiting -= size;
        if (this._ws.readyState === 1) this._put(data, size);
      });
    }
    _after(what) { this._queue = (this._queue ?? Promise.resolve()).then(what); }
    _put(data, size) {
      // As the app: a secret meant for another host closes the socket (1008).
      const text = typeof data === "string";
      try { checkSecrets(this._entry.host, text ? data : "", text ? null : data); } catch (e) {
        this._entry.result = "refused: " + e.message;
        this._end(1008, "policy");
        return;
      }
      this._entry.sent += size;
      this._ws.send(data);
    }
    // What the plugin sent before goes out first, as in browsers.
    close(code, reason) {
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException("A close code is 1000 or 3000 to 4999.", "InvalidAccessError");
      if (NodeBuffer.byteLength(String(reason ?? "")) > 123) throw new DOMException("A close reason is 123 bytes at most.", "SyntaxError");
      if (this.readyState > 1) return;
      if (!this._waiting) { this._end(code ?? 1000, reason); return; }
      this._closing = true;
      this._after(() => this._end(code ?? 1000, reason));
    }
    // A client may only send 1000 or 3000–4999; the limits' 1008/1009 and
    // switching off (1001) close with 1000 on the wire.
    _end(code, reason) {
      if (this._refused || this._ws.readyState > 1) return;
      // The reason reaches the site too, so a secret may not ride in it.
      try { checkSecrets(this._entry.host, String(reason ?? "")); } catch (e) { this._entry.result = "refused: " + e.message; code = 1008; reason = "policy"; }
      // The plugin is told the real reason (1008, 1009, 1001); the wire gets 1000.
      this._closeCode = code; this._closeReason = reason ?? "";
      this._ws.close(code === 1000 || code >= 3000 ? code : 1000, reason);
    }
  };
}

// Spec 1.1: the plugin's own small store, here in memory only.
const store = new Map();
const storeSize = () => [...store].reduce((n, [k, v]) => n + NodeBuffer.byteLength(k) + NodeBuffer.byteLength(v), 0);
const storage = {
  async get(k) { if (!m.storage) throw new Error("storage isn't declared"); return store.get(String(k)) ?? null; },
  async set(k, v) {
    if (!m.storage) throw new Error("storage isn't declared");
    const before = store.get(String(k));
    store.set(String(k), String(v));
    if (storeSize() > LIMITS.storage) { before === undefined ? store.delete(String(k)) : store.set(String(k), before); throw new Error("storage is full: 64 KB at most"); }
  },
  async delete(k) { if (!m.storage) throw new Error("storage isn't declared"); store.delete(String(k)); },
  async keys() { if (!m.storage) throw new Error("storage isn't declared"); return [...store.keys()]; },
};

// Spec 1.3: files handed to the app. Written to a temporary folder here.
const OUT = { file: 100 << 20, perCall: 200 << 20, count: 10 };
const KINDS = ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/quicktime", "video/webm",
  "audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg", "application/pdf", "text/plain"];
const outDir = v13 ? mkdtempSync(join(tmpdir(), "batiyao-plugin-files-")) : null;
const handed = new Map(); // uri -> {path, mimeType, name, size}
let handedBytes = 0;
function sniff(path) {
  const b = NodeBuffer.alloc(16); const fd = openSync(path, "r"); readSync(fd, b, 0, 16, 0); closeSync(fd);
  const h = b.toString("latin1");
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (h.startsWith("\x89PNG")) return "image/png";
  if (h.startsWith("GIF8")) return "image/gif";
  if (h.startsWith("RIFF") && h.slice(8, 12) === "WEBP") return "image/webp";
  if (h.startsWith("RIFF") && h.slice(8, 12) === "WAVE") return "audio/wav";
  if (h.slice(4, 8) === "ftyp") return h.slice(8, 11) === "M4A" ? "audio/mp4" : h.slice(8, 10) === "qt" ? "video/quicktime" : "video/mp4";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
  if (h.startsWith("ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return (b[1] & 0x06) === 0 ? "audio/aac" : "audio/mpeg";
  if (h.startsWith("OggS")) return "audio/ogg";
  if (h.startsWith("%PDF")) return "application/pdf";
  return "text/plain";
}
const sameFamily = (a, b) => a === b || (a.startsWith("video/") && b.startsWith("video/")) || (a.startsWith("audio/") && b.startsWith("audio/"));
let inCall = false;
function openFile({ mimeType, name } = {}) {
  if (!inCall) throw new TypeError("files: only while answering a tools/call");
  if (!KINDS.includes(mimeType)) throw new TypeError(`files: "${mimeType}" isn't a kind the app takes`);
  if (handed.size >= OUT.count) throw new TypeError("files: too many in one call");
  const uri = "batiyao-file:" + crypto.randomUUID();
  const path = join(outDir, uri.slice(13));
  const fd = openSync(path, "w");
  let size = 0, done = false;
  const toBytes = (c) => c instanceof ArrayBuffer ? new Uint8Array(c) : ArrayBuffer.isView(c) ? new Uint8Array(c.buffer, c.byteOffset, c.byteLength) : null;
  return {
    async write(chunk) {
      if (done) throw new TypeError("files: already closed");
      const bytes = chunk instanceof Blob ? new Uint8Array(await chunk.arrayBuffer()) : toBytes(chunk);
      if (!bytes) throw new TypeError("files: write takes an ArrayBuffer, a typed array or a Blob");
      if (size + bytes.length > OUT.file || handedBytes + size + bytes.length > OUT.perCall) { this.abort(); throw new TypeError("files: over the size limit"); }
      writeSync(fd, bytes); size += bytes.length;
    },
    async close() {
      if (done) throw new TypeError("files: already closed");
      done = true; closeSync(fd);
      const real = sniff(path);
      if (!sameFamily(real, mimeType)) { rmSync(path); throw new TypeError(`files: the bytes are ${real}, not ${mimeType}`); }
      handedBytes += size;
      handed.set(uri, { path, mimeType, name, size });
      activity.push({ kind: "file", host: name ?? "(no name)", at: new Date().toISOString(), result: `handed over, ${mimeType}`, received: size });
      return uri;
    },
    abort() { if (!done) { done = true; closeSync(fd); rmSync(path, { force: true }); } },
  };
}
async function putFile(data, meta) {
  const f = openFile(meta);
  try {
    if (data && typeof data.getReader === "function") {
      const r = data.getReader();
      for (;;) { const { value, done } = await r.read(); if (done) break; await f.write(value); }
    } else await f.write(data);
    return await f.close();
  } catch (e) { f.abort(); throw e; }
}

let handler = null;
let onProgress = () => {};
const plugin = { serve: (h) => { handler = h; }, config };
if (v13) plugin.files = { put: putFile, open: async (meta) => openFile(meta) };
if (v12) {
  plugin.signIn = async (id) => {
    const si = signIns.get(id);
    if (!si) throw new Error(`no sign-in "${id}" in the manifest`);
    activity.push({ kind: "sign-in", host: originOf(new URL(si.authorization_endpoint)), at: new Date().toISOString(), result: si.token ? "signed in" : "not signed in (set BATIYAO_PLUGIN_SIGN_IN)" });
    return Boolean(si.token);
  };
  const declared = (id) => { const si = signIns.get(id); if (!si) throw new Error(`no sign-in "${id}" in the manifest`); return si; };
  plugin.signedIn = async (id) => Boolean(declared(id).token);
  plugin.signOut = async (id) => { declared(id).token = null; };
}
if (v11) {
  plugin.storage = storage;
  plugin.notify = (n) => {
    if (n?.method === "notifications/progress") onProgress(n.params);
    else if (n?.method === "notifications/message") print("[plugin log]", n.params?.data);
    else if (n?.method === "notifications/tools/list_changed") print("[plugin] tool list changed");
  };
}
Object.freeze(plugin);
const say = (...a) => print("[plugin log]", ...a);
// Timer ids are numbers, as in a browser.
const timers = new Map(); let nextTimer = 1;
const timer = (start) => (fn, ms, ...args) => {
  const id = nextTimer++;
  timers.set(id, start(() => { if (start === setTimeout) timers.delete(id); fn(...args); }, ms));
  return id;
};
const stopTimer = (stop) => (id) => { stop(timers.get(id)); timers.delete(id); };
// The page's closed list ("What the sandbox gives you"), and nothing else.
const LIST = {
  batiyao: Object.freeze({ plugin }),
  fetch: sandboxFetch, Headers, Request, Response, FormData, Blob, ReadableStream,
  URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, structuredClone, queueMicrotask,
  setTimeout: timer(setTimeout), clearTimeout: stopTimer(clearTimeout), setInterval: timer(setInterval), clearInterval: stopTimer(clearInterval),
  AbortController, AbortSignal, Event, EventTarget, MessageEvent, CloseEvent, DOMException,
  performance: Object.freeze({ now: performance.now.bind(performance) }),
  crypto: Object.freeze({ getRandomValues: crypto.getRandomValues.bind(crypto), randomUUID: crypto.randomUUID.bind(crypto), subtle: crypto.subtle }),
  console: Object.freeze({ log: say, info: say, warn: say, error: say, debug: say, trace: say }),
  ...(v11 ? { WebSocket: makeWebSocket() } : {}),
};
// Everything of the language itself, but Intl and SharedArrayBuffer, which
// the page doesn't promise.
const LANGUAGE = new Set(vm.runInNewContext("Object.getOwnPropertyNames(globalThis)").filter((n) => n !== "Intl" && n !== "SharedArrayBuffer"));
process.on("unhandledRejection", (e) => print("[plugin log] Unhandled:", e?.stack ?? e));
// Node's own Response and WebSocket look for these by their global names.
// Node's code gets Node's; the plugin gets the list's, or nothing, and may
// set its own.
const nodes = { global: globalThis, Buffer: NodeBuffer, process, setImmediate, clearImmediate, TransformStream, MessagePort,
  setTimeout, clearTimeout, setInterval, clearInterval, performance, crypto };
const callerIsNode = () => {
  const { stackTraceLimit, prepareStackTrace } = Error;
  Error.stackTraceLimit = 3; Error.prepareStackTrace = (_, sites) => sites[2]?.getFileName() ?? "";
  const from = new Error().stack;
  Object.assign(Error, { stackTraceLimit, prepareStackTrace });
  return String(from).startsWith("node:");
};
for (const n of Object.getOwnPropertyNames(globalThis)) if (!LANGUAGE.has(n)) delete globalThis[n];
for (const [n, value] of Object.entries({ ...LIST, self: globalThis })) {
  const fixed = ["fetch", "WebSocket", "console", "batiyao"].includes(n);
  if (!(n in nodes)) Object.defineProperty(globalThis, n, { value, writable: !fixed, configurable: !fixed, enumerable: true });
}
for (const [n, own] of Object.entries(nodes)) {
  let value = LIST[n];
  Object.defineProperty(globalThis, n, { get: () => (callerIsNode() ? own : value), set: (v) => { value = v; }, configurable: true, enumerable: n in LIST });
}
vm.runInThisContext(readFileSync(join(dir, m.entry_point), "utf8"), { filename: m.entry_point });
if (!handler) fail("the entry point never called batiyao.plugin.serve");

let nextId = 1;
async function send(method, params, notify = false) {
  const message = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: nextId++, method, params };
  // 60 seconds, and in 1.1 another 60 for each progress notification, up to 300.
  const started = Date.now();
  let clock;
  const stop = () => unlater(clock);
  const deadline = new Promise((_, no) => {
    const arm = () => {
      stop();
      const left = Math.min(LIMITS.call, LIMITS.callMax - (Date.now() - started));
      clock = later(() => no(new Error("no answer in time")), left);
    };
    arm();
    onProgress = (p) => { print("[progress]", JSON.stringify(p)); if (v11 && p?.progressToken === params?._meta?.progressToken) arm(); };
  });
  let answer;
  try { answer = await Promise.race([handler(structuredClone(message)), deadline]); } catch (e) { fail(`${method}: ${e?.message ?? e}`); }
  stop();
  if (notify) return null;
  if (answer?.id !== message.id) fail(`${method}: the answer's id doesn't match`);
  return answer;
}

const init = await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Batiyao", version: "2" } });
print("initialize →", JSON.stringify(init.result));
await send("notifications/initialized", undefined, true);
const list = await send("tools/list", {});
print("tools/list →", list.result.tools.map((t) => t.name).join(", "));
// A plugin may leave out a tool the person's account can't use (1.1), but
// never serve one its manifest doesn't show.
const served = list.result.tools.map((t) => t.name);
for (const n of served) if (!m.tools.some((t) => t.name === n)) fail(`tools/list has "${n}", which isn't in the manifest's tools`);
for (const t of m.tools) {
  const now = list.result.tools.find((x) => x.name === t.name);
  if (!now) print(`Not offered now: ${t.name}`);
  else if (JSON.stringify(now.inputSchema) !== JSON.stringify(t.inputSchema) || now.description !== t.description) print(`Note: tools/list describes ${t.name} differently; people and the AI see the manifest's.`);
}
if (toolName && !served.includes(toolName)) fail(`${toolName} isn't one of its tools`);
if (toolName) {
  const takes = m.tools.find((t) => t.name === toolName).inputSchema?.properties ?? {};
  for (const [k, v] of Object.entries(toolArgs)) {
    if (takes[k]?.contentEncoding !== "base64" || !String(v).startsWith("@")) continue;
    const file = readFileSync(v.slice(1));
    if (file.length > LIMITS.file) fail(`${v.slice(1)} is over 8 MB, the most the app sends`);
    toolArgs[k] = file.toString("base64");
  }
  inCall = true;
  const call = await send("tools/call", { name: toolName, arguments: toolArgs, _meta: { progressToken: "sim-1" } });
  inCall = false;
  // As the app: a link to a file this call didn't hand over is dropped.
  const named = new Set();
  if (v13 && call.result?.content) {
    call.result.content = call.result.content.filter((c) => {
      if (c.type !== "resource_link" || !String(c.uri).startsWith("batiyao-file:")) return true;
      if (handed.has(c.uri)) { named.add(c.uri); return true; }
      print(`[plugin log] link dropped: ${c.uri} wasn't handed over in this call`);
      return false;
    });
  }
  const size = NodeBuffer.byteLength(JSON.stringify(call));
  if (size > LIMITS.answer) fail(`the answer is ${(size / (1 << 20)).toFixed(1)} MB; 16 MB at most. Hand a large file over with batiyao.plugin.files (1.3)`);
  // As the app: an answer goes on to an AI model, so a secret may not be in it.
  for (const [value, , key] of secrets) if (value.length >= 8 && holds(JSON.stringify(call), value)) fail(`the answer has the setting "${key}" in it`);
  print("tools/call →", JSON.stringify(call.result ?? call.error, null, 2));
  if (v13) {
    // Files named in the answer are the person's; any other is deleted.
    for (const [uri, f] of handed) {
      if (named.has(uri)) print(`[file for the person] ${f.name ?? ""} ${f.mimeType} ${f.size} B → ${f.path}`);
      else { rmSync(f.path, { force: true }); print(`[file deleted, not in the answer] ${f.name ?? uri}`); }
    }
  }
  const made = m.tools.find((t) => t.name === toolName);
  if (made && MAKER.test(made.name) && call.result && !call.result.isError) {
    const sc = call.result.structuredContent ?? {};
    if (!Object.keys(sc).some((k) => k.endsWith("_id"))) fail(`tool ${toolName}: rule 5, the result's structuredContent must carry its <kind>_id`);
  }
}
for (const s of sockets) s._end(1001, "switched off");
print("\nConnections tried (the app's activity list):");
for (const a of activity) print(`  ${a.at}  ${a.kind.padEnd(9)} ${a.host}  ${a.result}${a.received !== undefined ? `  in ${a.received} B` : ""}${a.sent ? `  out ${a.sent} B` : ""}${a.note ? `  (${a.note})` : ""}`);
