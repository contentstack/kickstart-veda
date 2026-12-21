import { timingSafeEqual } from "node:crypto";
import { ContentEditError, replaceText } from "@/lib/content-edit";

// Backs the "Contentstack: update selected text" command in the Vercel Toolbar
// (components/ContentstackEditCommand.tsx). The browser sends the text the editor
// selected on the page and its replacement; lib/content-edit does the rest.

type Body = { url?: string; selected?: string; replacement?: string };

function isAuthorized(request: Request) {
  const secret = process.env.CONTENTSTACK_EDIT_SECRET;
  const given = request.headers.get("x-edit-secret");
  if (!secret || !given) return false;

  const a = Buffer.from(secret);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  if (!isAuthorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as Body;

  try {
    const result = await replaceText(body.url?.trim() || "/", body.selected ?? "", body.replacement ?? "");
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof ContentEditError ? error.status : 502;
    if (status >= 500) console.error("[update-text]", message);
    return Response.json({ error: message }, { status });
  }
}
