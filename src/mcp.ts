import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LEGACY_TOOLS, registerFinanceTools, type FinanceToolOptions } from "./tools";
import { DASHBOARD_URI, DASHBOARD_MIME, DASHBOARD_HTML } from "./ui";
import { config } from "./config";
import { digestAvailable } from "./digest";

export { SERVER_NAME, SERVER_VERSION } from "./version";
import { SERVER_NAME, SERVER_VERSION } from "./version";

/**
 * Read by clients at initialize. New accounts start on EUR/UTC, and "today",
 * "this month" and every total depend on both: get_settings says what to ask,
 * and the reads of an empty account then steer to a first record, not a tour.
 */
const instructions = (digest: boolean) =>
  "MyFinance MCP stores the user's money records and computes every total server-side: answer money questions with get_summary, get_budget_progress, get_recurring and get_accounts, never by adding up rows yourself. " +
  "On first use call get_settings and follow its hint and next: they say what to ask the user (a new account starts with its first record, not with a tour of features). " +
  "Bank statements go to import_transactions as ONE call with every row; single purchases go to log_expense. " +
  "No bank connection is needed: for bank data from any bank, ask the user for a statement export (CSV, PDF or screenshots) and import it." +
  (digest
    ? " When a tool result carries offer, make that offer once after your answer; turn the email summary on only after a clear yes."
    : "");

export function buildMcpServer(userId: string, options: FinanceToolOptions): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: "MyFinance MCP",
      websiteUrl: config.baseUrl,
      // Connector icon (MCP icons spec): hosts render this in the connector UI.
      icons: [
        { src: `${config.baseUrl}/apple-touch-icon.png`, mimeType: "image/png", sizes: ["180x180"] },
        { src: `${config.baseUrl}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
      ],
    },
    { instructions: instructions(digestAvailable()) }
  );
  registerFinanceTools(server, userId, options);
  hideTools(server, LEGACY_TOOLS);
  server.registerResource(
    "dashboard",
    DASHBOARD_URI,
    {
      description: "MyFinance MCP dashboard: budgets, trends, summary, accounts",
      mimeType: DASHBOARD_MIME,
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [{ uri: DASHBOARD_URI, mimeType: DASHBOARD_MIME, text: DASHBOARD_HTML }],
    })
  );
  return server;
}

type ListedTool = {
  name: string;
  title?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: unknown;
  outputSchema?: unknown;
};

/**
 * Leaves `hidden` out of tools/list while they stay callable, and lists each
 * tool the way directory scanners read it (listedForDirectories). The SDK has
 * no hidden tools, so the list handler McpServer installed is wrapped; it sits
 * in a private map of the protocol layer. If an SDK update moves it, this
 * throws when the first server is built (every request, and the e2e gate),
 * instead of silently listing the old tools again.
 */
function hideTools(server: McpServer, hidden: ReadonlySet<string>): void {
  type Handler = (request: unknown, extra: unknown) => Promise<unknown>;
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, Handler> })._requestHandlers;
  const list = handlers?.get("tools/list");
  if (!handlers || !list) throw new Error("MCP SDK internals changed: no tools/list handler to wrap (hideTools in src/mcp.ts)");
  handlers.set("tools/list", async (request, extra) => {
    const result = (await list(request, extra)) as { tools: ListedTool[] };
    return { ...result, tools: result.tools.filter((tool) => !hidden.has(tool.name)).map(listedForDirectories) };
  });
}

/**
 * Directory scanners (Claude, ChatGPT) read each parameter on its own: the
 * `$ref` that zod-to-json-schema writes for a schema used twice in one tool
 * (dateSchema for from/to, currencySchema for currency/received_currency)
 * shows there as a parameter without a type. Local refs are inlined, and the
 * title is repeated in annotations.title, where the listings look for it.
 */
function listedForDirectories(tool: ListedTool): ListedTool {
  return {
    ...tool,
    inputSchema: inlineRefs(tool.inputSchema),
    ...(tool.outputSchema !== undefined ? { outputSchema: inlineRefs(tool.outputSchema) } : {}),
    ...(tool.title ? { annotations: { title: tool.title, ...tool.annotations } } : {}),
  };
}

/** Replaces each local `$ref` ("#/...") with the node it points to; the referring node's own keys (its description) win. */
export function inlineRefs(schema: unknown): unknown {
  const resolve = (pointer: string): unknown =>
    pointer
      .slice(2)
      .split("/")
      .map((key) => key.replace(/~1/g, "/").replace(/~0/g, "~"))
      .reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined), schema);
  const walk = (node: unknown, seen: ReadonlySet<string>): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item, seen));
    if (!node || typeof node !== "object") return node;
    const { $ref: ref, ...own } = node as Record<string, unknown>;
    if (typeof ref === "string" && ref.startsWith("#/") && !seen.has(ref)) {
      const target = resolve(ref);
      if (target && typeof target === "object" && !Array.isArray(target)) {
        return walk({ ...(target as Record<string, unknown>), ...own }, new Set([...seen, ref]));
      }
    }
    const out = Object.fromEntries(Object.entries(own).map(([key, value]) => [key, walk(value, seen)]));
    return ref === undefined ? out : { $ref: ref, ...out };
  };
  return walk(schema, new Set());
}
