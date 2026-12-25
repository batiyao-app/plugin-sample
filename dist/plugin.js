// The Batiyao AI plugin sample (developer.batiyao.com/ai-plugins).
// One read-only tool that reads one allowed host. Plain JavaScript with no
// dependencies, so this file is already the bundle the manifest lists.

const manifest = {
  name: "wiki-summary",
  version: "1.1.1",
};

const tools = [
  {
    name: "wiki_summary",
    description: "Get the short summary of an English Wikipedia article, by its title.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string", description: 'The article\'s title, e.g. "Taj Mahal"' } },
      required: ["title"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

async function wikiSummary(args) {
  const title = typeof args?.title === "string" ? args.title.trim() : "";
  if (!title) return text("Say which article: a title such as \"Taj Mahal\".", true);
  const url = "https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(title.replace(/ /g, "_"));
  let res;
  try {
    // Batiyao adds no headers of its own, and Wikipedia refuses a request
    // that doesn't say who is asking.
    res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "wiki-summary/1.1.1 (https://github.com/batiyao-app/plugin-sample)" } });
  } catch {
    return text("Couldn't reach Wikipedia. Try again in a moment.", true);
  }
  if (res.status === 404) return text(`Wikipedia has no article called "${title}".`, true);
  if (!res.ok) return text(`Wikipedia answered ${res.status}. Try again later.`, true);
  const page = await res.json();
  const lines = [page.title, page.description, "", page.extract, "", page.content_urls?.desktop?.page].filter((l) => l !== undefined);
  return text(lines.join("\n").trim());
}

async function handle(message) {
  const { id, method, params } = message;
  if (id === undefined) return null; // a notification: nothing to answer
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: manifest,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools });
    case "tools/call":
      if (params?.name === "wiki_summary") return ok(await wikiSummary(params.arguments));
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } };
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

batiyao.plugin.serve(handle);
