/**
 * Stackby MCP Server — HTTP entry point for hosted mode (e.g. ChatGPT, ALB, Claude.ai connector).
 * Per-request auth via X-Stackby-API-Key or Authorization: Bearer <token>.
 * GET /health for ALB health checks; POST /mcp and GET /mcp for MCP.
 *
 * OAuth discovery (Claude.ai connector flow):
 *   1. Claude calls POST /mcp → 401 with WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"
 *   2. Claude fetches /.well-known/oauth-protected-resource → { authorization_servers: ["https://stackby.com/api"] }
 *   3. Claude fetches https://stackby.com/api/.well-known/oauth-authorization-server
 *   4. Claude completes OAuth flow with Stackby, gets JWT
 *   5. Claude calls POST /mcp with Authorization: Bearer <jwt>
 */
import * as http from "node:http";
import { createStackbyMcpServer } from "./mcp-server.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { runWithRequestContext } from "./request-context.js";
import { handleDocsRequest } from "./docs-portal.js";

const PORT = Number(process.env.PORT) || 3001;
const STACKBY_AUTH_SERVER = "https://stackby.com/api";
const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const DOCS_PATH = "/docs";
const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
const OAUTH_TOKEN_PATH = "/oauth/token";
const OAUTH_PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const OAUTH_MCP_PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource/mcp";
const OAUTH_WELL_KNOWN_PATH = "/.well-known/oauth-authorization-server";
const OAUTH_MCP_WELL_KNOWN_PATH = "/mcp/.well-known/oauth-authorization-server";
const OAUTH_WELL_KNOWN_MCP_PATH = "/.well-known/oauth-authorization-server/mcp";

/** Normalize path for comparison (lowercase, no trailing slash). */
function normalizePath(raw: string): string {
  const p = (raw || "").split("?")[0].trim().toLowerCase();
  return p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
}

function getApiKeyFromRequest(req: http.IncomingMessage): string | undefined {
  for (const name of ["x-stackby-api-key", "x-api-key", "api-key"] as const) {
    const header = req.headers[name];
    if (typeof header === "string" && header.trim()) return header.trim();
  }
  return undefined;
}

function getBearerTokenFromRequest(req: http.IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || undefined;
}

function getRequestOrigin(req: http.IncomingMessage): { host: string; proto: string } {
  const host = (typeof req.headers["x-forwarded-host"] === "string" && req.headers["x-forwarded-host"].split(",")[0].trim())
    || req.headers.host
    || "mcp.stackby.com";
  const forwardedProto = typeof req.headers["x-forwarded-proto"] === "string"
    ? req.headers["x-forwarded-proto"].split(",")[0].trim().toLowerCase()
    : "";
  const proto = forwardedProto === "http" || forwardedProto === "https"
    ? forwardedProto
    : host.includes("localhost") ? "http" : "https";
  return { host, proto };
}

function applyCorsHeaders(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Stackby-API-Key, x-api-key, api-key, X-Stackby-API-URL, Mcp-Session-Id, MCP-Protocol-Version"
  );
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
}

function getApiUrlFromRequest(req: http.IncomingMessage): string | undefined {
  const header = req.headers["x-stackby-api-url"];
  return typeof header === "string" && header.trim() ? header.trim() : undefined;
}

/** Read and parse POST body once. SDK uses parsedBody when provided and does not read from req. */
async function readBody(req: http.IncomingMessage): Promise<{ body: unknown; rawLength: number }> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const rawLength = raw.length;
  if (!raw.trim()) return { body: undefined, rawLength };
  try {
    return { body: JSON.parse(raw) as unknown, rawLength };
  } catch {
    return { body: undefined, rawLength };
  }
}

/** Serialize any thrown value into a JSON-safe object so the client sees the real error. */
function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      error: "MCP handler error",
      name: err.name,
      message: err.message,
      stack: err.stack,
      ...("code" in err && typeof (err as { code: unknown }).code === "string" && { code: (err as { code: string }).code }),
    };
  }
  return {
    error: "MCP handler error",
    message: String(err),
  };
}

async function main(): Promise<void> {
  // Log unhandled rejections (e.g. from SDK after response started) so hosted logs show the real error
  process.on("unhandledRejection", (reason, promise) => {
    console.error("[MCP] Unhandled rejection:", reason);
  });

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "";
    const path = normalizePath(url);
    applyCorsHeaders(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (path === HEALTH_PATH && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("OK");
      return;
    }
    // Documentation portal -- GET /docs and GET /docs/*
    if ((path === DOCS_PATH || path.startsWith("/docs/")) && req.method === "GET") {
      await handleDocsRequest(req, res, url);
      return;
    }

    if (path === MCP_PATH && (req.method === "POST" || req.method === "GET" || req.method === "DELETE")) {
      const apiKey = getApiKeyFromRequest(req);
      const bearerToken = getBearerTokenFromRequest(req);
      const apiUrl = getApiUrlFromRequest(req);
      if (!apiKey && !bearerToken) {
        const { host, proto } = getRequestOrigin(req);
        const resourceMetaUrl = `${proto}://${host}${OAUTH_PROTECTED_RESOURCE_PATH}`;
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${resourceMetaUrl}"`,
        });
        res.end(JSON.stringify({
          error: "unauthorized",
          error_description: "Send X-Stackby-API-Key or Authorization: Bearer <token>. Get a PAT at stackby.com → Settings → Developer API.",
        }));
        return;
      }
      try {
        let parsedBody: unknown;
        if (req.method === "POST") {
          const { body, rawLength } = await readBody(req);
          parsedBody = body;
          // POST body was empty or invalid JSON; stream is consumed so SDK must not read req. Return 400 ourselves.
          if (parsedBody === undefined) {
            console.error("[MCP /mcp] POST body empty or invalid JSON, raw length:", rawLength);
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32700,
                  message: rawLength === 0 ? "Parse error: Request body is empty" : "Parse error: Invalid JSON",
                },
                id: null,
              })
            );
            return;
          }
        } else {
          parsedBody = undefined;
        }
        // Stateless: use a fresh server + transport per request so we never hit "Already connected to a transport".
        const mcpServer = createStackbyMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        await mcpServer.connect(transport);
        // Pass parsedBody explicitly so the SDK uses it and does not read from req (stream already consumed).
        await runWithRequestContext({ apiKey, bearerToken, apiUrl }, () => transport.handleRequest(req, res, parsedBody));
      } catch (err) {
        const payload = serializeError(err);
        const message = (payload.message as string) ?? String(err);
        console.error("[MCP /mcp] Error handling request:", message);
        if (payload.stack) console.error(payload.stack);
        const errorHeader = encodeURIComponent(message.slice(0, 200));
        if (!res.headersSent) {
          res.writeHead(500, {
            "Content-Type": "application/json; charset=utf-8",
            "X-MCP-Error": errorHeader,
          });
          res.end(JSON.stringify(payload));
        } else {
          try {
            res.setHeader("X-MCP-Error", errorHeader);
          } catch {
            // headers already sent
          }
        }
      }
      return;
    }

    // Step 2 of Claude OAuth discovery: resource metadata → tells Claude which auth server to use.
    if ((path === OAUTH_PROTECTED_RESOURCE_PATH || path === OAUTH_MCP_PROTECTED_RESOURCE_PATH) && req.method === "GET") {
      const { host, proto } = getRequestOrigin(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        resource: `${proto}://${host}/mcp`,
        authorization_servers: [STACKBY_AUTH_SERVER],
        scopes_supported: ["schema:read", "schema:write", "data:read", "data:write",
          "schema.stacks:read", "schema.stacks:write", "data.records:read", "data.records:write"],
        bearer_methods_supported: ["header"],
      }));
      return;
    }

    // Step 3 of Claude OAuth discovery: proxy to Stackby's real auth server metadata so Claude
    // gets the correct issuer, endpoints, and PKCE config (not the MCP server's URL).
    if (
      (path === OAUTH_WELL_KNOWN_PATH || path === OAUTH_MCP_WELL_KNOWN_PATH || path === OAUTH_WELL_KNOWN_MCP_PATH) &&
      req.method === "GET"
    ) {
      try {
        const proxyRes = await fetch(`${STACKBY_AUTH_SERVER}/.well-known/oauth-authorization-server`);
        const data = await proxyRes.text();
        res.writeHead(proxyRes.status, { "Content-Type": "application/json" });
        res.end(data);
      } catch {
        // Fallback inline metadata when Stackby is unreachable
        const { host, proto } = getRequestOrigin(req);
        const baseUrl = `${proto}://${host}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          issuer: STACKBY_AUTH_SERVER,
          authorization_endpoint: `${baseUrl}/oauth/authorize`,
          token_endpoint: `${baseUrl}/oauth/token`,
          registration_endpoint: `${STACKBY_AUTH_SERVER}/oauth/register`,
          jwks_uri: `${STACKBY_AUTH_SERVER}/.well-known/jwks.json`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["schema:read", "schema:write", "data:read", "data:write"],
        }));
      }
      return;
    }

    if (path === OAUTH_AUTHORIZE_PATH && req.method === "GET") {
      // Proxy /oauth/authorize to the main site
      const queryString = url.split("?")[1] || "";
      const targetUrl = `https://stackby.com/oauth/authorize${queryString ? `?${queryString}` : ""}`;
      res.writeHead(302, { Location: targetUrl });
      res.end();
      return;
    }

    if (path === OAUTH_TOKEN_PATH && req.method === "POST") {
      // Proxy /oauth/token to the main site
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        const rawBody = Buffer.concat(chunks);

        const targetUrl = "https://stackby.com/api/oauth/token";

        // Forward the request to stackby.com/api/oauth/token
        const proxyRes = await fetch(targetUrl, {
          method: "POST",
          headers: {
            "Content-Type": req.headers["content-type"] || "application/x-www-form-urlencoded",
            ...(req.headers["authorization"] ? { "Authorization": req.headers["authorization"] } : {}),
            "Accept": "application/json"
          },
          body: rawBody,
        });

        const proxyData = await proxyRes.text();

        res.writeHead(proxyRes.status, {
          "Content-Type": proxyRes.headers.get("content-type") || "application/json",
        });
        res.end(proxyData);
      } catch (err) {
        console.error("[OAuth /oauth/token] Error proxying token request:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Failed to proxy token request" }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(PORT, () => {
    console.log(`Stackby MCP HTTP server listening on port ${PORT}`);
    console.log(`  GET  ${DOCS_PATH} -- documentation portal`);
    console.log(`  GET  ${HEALTH_PATH} — health check`);
    console.log(`  POST ${MCP_PATH} — MCP (send X-Stackby-API-Key or Authorization: Bearer <key>)`);
    console.log(`  GET  ${MCP_PATH} — MCP SSE`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

