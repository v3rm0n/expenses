import { config, validMcpToken, validMcpWriteToken } from "./config";
import { digest, equalSecret } from "./crypto";

export function mcpWriteSession() {
  return validMcpWriteToken()
    ? digest(`expenses:mcp-write:${config.mcpWriteToken}`)
    : null;
}

export function mcpAccess(authorization: string | null) {
  const token = /^Bearer ([a-f\d]{64})$/i.exec(authorization || "")?.[1];
  if (!token) return null;
  const writeSession = mcpWriteSession();
  if (writeSession && equalSecret(token, config.mcpWriteToken))
    return { writeSession };
  if (validMcpToken() && equalSecret(token, config.mcpToken))
    return { writeSession: null };
  return null;
}
