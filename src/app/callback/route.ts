import { NextRequest, NextResponse } from "next/server";
import { requireOwner } from "@/server/auth";
import { completeBankAuthorization } from "@/server/banking";
import { migrate } from "@/server/db";
import { config } from "@/server/config";
import { AppError, publicError } from "@/server/errors";
import { mcpWriteSession } from "@/server/mcp-auth";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  const target = new URL("/connections", config.appUrl);
  try {
    await migrate();
    const owner = await requireOwner(),
      params = request.nextUrl.searchParams;
    const state = params.get("state") || "";
    const sessionHash = /^mcp_[\w-]{43}$/.test(state)
      ? mcpWriteSession()
      : owner.token_hash;
    if (!sessionHash)
      throw new AppError(
        "This bank authorization has expired. Start a new connection.",
      );
    await completeBankAuthorization(
      state,
      params.get("code") || "",
      sessionHash,
      params.get("error") || undefined,
    );
    target.searchParams.set("connected", "true");
  } catch (error) {
    target.searchParams.set("error", publicError(error));
  }
  return NextResponse.redirect(target, {
    status: 303,
    headers: { "Cache-Control": "private, no-store" },
  });
}
