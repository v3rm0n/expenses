import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { NextRequest } from "next/server";
import { assertOrigin } from "@/server/auth";
import { validMcpToken, validMcpWriteToken } from "@/server/config";
import { AppError } from "@/server/errors";
import { createExpensesMcpServer } from "@/server/mcp";
import { mcpAccess } from "@/server/mcp-auth";
import { MAX_OWNER_MCP_BODY } from "@/server/mcp-operations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cacheControl = "private, no-store";

function errorResponse(
  status: number,
  message: string,
  code = -32000,
  headers?: Record<string, string>,
) {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { "Cache-Control": cacheControl, ...headers } },
  );
}

async function handle(request: NextRequest) {
  if (request.headers.has("origin")) {
    try {
      assertOrigin(request);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return errorResponse(error.status, error.message);
    }
  }
  if (!validMcpToken() && !validMcpWriteToken())
    return errorResponse(404, "MCP is disabled.");
  const access = mcpAccess(request.headers.get("authorization"));
  if (!access)
    return errorResponse(
      401,
      "An Expenses MCP bearer token is required.",
      -32000,
      {
        "WWW-Authenticate": 'Bearer realm="expenses-mcp"',
      },
    );
  if (request.method !== "POST")
    return errorResponse(405, "Method not allowed.", -32000, { Allow: "POST" });

  const server = createExpensesMcpServer(
    access.writeSession
      ? { request, sessionHash: access.writeSession }
      : undefined,
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: access.writeSession ? MAX_OWNER_MCP_BODY : 64 * 1024,
  });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    response.headers.set("Cache-Control", cacheControl);
    return response;
  } finally {
    await server.close();
  }
}

export { handle as POST, handle as GET, handle as DELETE };
