import { timingSafeEqual } from "node:crypto";
import { load } from "cheerio";
import { generateText } from "ai";
import { ContentEditError, applyChange, locateText, parseFieldTag, readField, replaceText, type FieldTarget } from "@/lib/content-edit";
import { addReaction, commentsConfigured, listUnresolvedThreads, replyToThread, updateMessage, type Thread } from "@/lib/vercel-comments";

// Comments bot, run by the cron in vercel.json. Reads this project's unresolved
// Vercel Toolbar comment threads and handles comments that mention @contentstack:
//
//   @contentstack up <new text>      replace the text with <new text> as written
//   @contentstack <instruction>      ask a model (AI Gateway) to rewrite the text
//                                    following the instruction, then replace it
//
// The target is the text the commenter highlighted (thread context.selection) or,
// for a pinned comment, the text of the element they clicked (context.selector,
// resolved against the live page). lib/content-edit updates and publishes the
// Contentstack entry. The bot replies in the thread and leaves it open.
// Vercel authenticates commenters, so no extra secret is needed from the editor.

export const maxDuration = 60;

// Public origin of the site, used to load a page when a thread has no href.
const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "http://localhost:3000");

const MARKER = "[contentstack-bot]";
const MENTION = /@contentstack\b:?\s*([\s\S]*)/i;
const MODEL = process.env.CONTENTSTACK_BOT_MODEL || "anthropic/claude-sonnet-5";
const USAGE =
  "Tell me what to change. Either give the exact text: `@contentstack up New title`, " +
  "or an instruction: `@contentstack make this shorter and more playful`. " +
  "Highlight the text first, or pin the comment on it.";

type Command = { kind: "literal"; text: string } | { kind: "instruction"; text: string } | { kind: "help" };
type Pending = { command: Command; messageId: string };

// Reactions on the command message: eyes while working, then a check or an x.
const react = (threadId: string, messageId: string, emoji: string) =>
  addReaction(threadId, messageId, emoji).catch((error) => console.error("[comments-bot] reaction:", error));

// The bot's visible status lives in one reply: posted as "On it" when the comment is
// picked up, then edited in place with the result. Every version starts with MARKER so
// pendingCommand() knows the command was answered.
async function postStatus(threadId: string, markdown: string) {
  try {
    return (await replyToThread(threadId, `${MARKER} ${markdown}`)).id;
  } catch (error) {
    console.error("[comments-bot] reply:", error);
    return undefined;
  }
}

async function setStatus(threadId: string, statusId: string | undefined, markdown: string) {
  const text = `${MARKER} ${markdown}`;
  try {
    if (statusId) await updateMessage(threadId, statusId, text);
    else await replyToThread(threadId, text);
  } catch (error) {
    console.error("[comments-bot] status:", error);
  }
}

function isAuthorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  const given = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!secret || !given) return false;
  const a = Buffer.from(secret);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseCommand(text: string): Command | undefined {
  const match = MENTION.exec(text);
  if (!match) return undefined;
  const rest = match[1].trim();
  if (!rest) return { kind: "help" };
  const literal = /^up\s+([\s\S]+)$/i.exec(rest);
  if (literal) return { kind: "literal", text: literal[1].trim().replace(/^["'“”]([\s\S]*)["'“”]$/, "$1").trim() };
  return { kind: "instruction", text: rest };
}

// The newest command in the thread that the bot has not answered yet.
function pendingCommand(thread: Thread) {
  const messages = [...thread.messages].sort((a, b) => a.timestamp - b.timestamp);
  let pending: Pending | undefined;
  for (const message of messages) {
    if (message.text.startsWith(MARKER)) {
      pending = undefined;
      continue;
    }
    const command = parseCommand(message.text);
    if (command) pending = { command, messageId: message.id };
  }
  return pending;
}

type Target = { field: FieldTarget; selected?: string } | { text: string };

const TAG_IN_CONTEXT = /data-cslp="([^"]+)"/g;

// Loads the page and returns the element the comment is pinned to, trying the full
// selector first and then progressively shorter suffixes of it.
async function pinnedElement(href: string, selector: string) {
  const response = await fetch(href, { cache: "no-store", headers: { accept: "text/html" } });
  if (!response.ok) throw new ContentEditError(`Could not load ${href} (${response.status})`, 502);
  const $ = load(await response.text());

  const parts = selector.split(" > ");
  for (let i = 0; i < parts.length; i++) {
    try {
      const element = $(parts.slice(i).join(" > ")).first();
      if (element.length) return { $, element };
    } catch {
      // Invalid selector fragment: try a shorter one.
    }
  }
  throw new ContentEditError(`Could not find the commented element on the page (${selector})`, 404);
}

// What to change. Preferred: the data-cslp tag of the pinned element (or its nearest
// tagged ancestor, or the first tagged element inside a pinned block), read from the
// React context Vercel captured or from the live page. Fallback: the highlighted or
// pinned text, matched against the entry data.
async function resolveTarget(thread: Thread): Promise<Target> {
  const context = thread.context ?? {};
  const selected = context.selection?.trim() || undefined;

  // 1. Tags in the captured component tree: the last one is closest to the element.
  const inContext = [...(context.frameworkContext ?? "").matchAll(TAG_IN_CONTEXT)].map((m) => m[1]);
  const fromContext = inContext.length ? parseFieldTag(inContext[inContext.length - 1]) : undefined;
  if (fromContext && !selected) return { field: fromContext };

  // 2. Tags in the live page around the pinned element.
  const path = context.path || "/";
  const href = context.href || new URL(path, SITE_URL).toString();
  let texts: string[] = [];
  if (context.selector) {
    const { $, element } = await pinnedElement(href, context.selector);
    const tagged = element.closest("[data-cslp]").first();
    const inside = tagged.length ? tagged : element.find("[data-cslp]").first();
    const tag = inside.attr("data-cslp");
    const field = tag ? parseFieldTag(tag) : fromContext;
    if (field) {
      // A highlighted selection inside a tagged element narrows the edit to that part.
      return selected && inside.text().includes(selected) ? { field, selected } : { field };
    }
    const add = (text: string) => {
      const t = text.trim();
      if (t && !texts.includes(t)) texts.push(t);
    };
    add(element.text());
    element.find("h1, h2, h3, h4, h5, h6, p, a, button, li, span").each((_, child) => add($(child).text()));
  }
  if (fromContext) return { field: fromContext, selected };

  // 3. No tags: match text against the entry data.
  if (selected) texts = [selected, ...texts];
  for (const text of texts) {
    try {
      await locateText(path, text);
      return { text };
    } catch (error) {
      if (error instanceof ContentEditError && (error.status === 404 || error.status === 409)) continue;
      throw error;
    }
  }
  throw new ContentEditError(
    selected
      ? `No field on ${path} contains "${selected}"`
      : "Could not match the commented element to a Contentstack field. Highlight the exact text instead.",
    404
  );
}

// Asks the model for the replacement text. Plain string model ids go through
// Vercel AI Gateway, authenticated with the deployment's OIDC token.
async function generateReplacement(current: string, instruction: string, pageTitle?: string) {
  const { text } = await generateText({
    model: MODEL,
    system:
      "You rewrite short pieces of website copy for a jewelry brand's site. " +
      "Reply with the replacement text only: no quotes, no explanation, no markdown. " +
      "Keep the same language, and keep capitalization style unless asked otherwise.",
    prompt: `Page: ${pageTitle ?? "unknown"}\nCurrent text: ${current}\nInstruction: ${instruction}`,
  });
  return text.trim().replace(/^["'“”]([\s\S]*)["'“”]$/, "$1").trim();
}

async function handle(thread: Thread) {
  const pending = pendingCommand(thread);
  if (!pending) return undefined;
  const { command, messageId } = pending;

  if (command.kind === "help") {
    await react(thread.id, messageId, "👀");
    await postStatus(thread.id, USAGE);
    return { thread: thread.id, status: "help" };
  }

  // Acknowledge right away, as a reaction and as a visible reply.
  await react(thread.id, messageId, "👀");
  const statusId = await postStatus(
    thread.id,
    `👀 On it: ${command.kind === "literal" ? `replacing with "${command.text}"` : command.text}`
  );

  const path = thread.context?.path || "/";
  try {
    if (command.kind === "instruction" && /\b(image|photo|picture|video|asset)\b/i.test(command.text)) {
      throw new ContentEditError("I can only change text for now, not images or other assets.", 400);
    }

    const target = await resolveTarget(thread);
    let result;
    if ("field" in target) {
      const current = target.selected ?? (await readField(target.field));
      const replacement =
        command.kind === "literal"
          ? command.text
          : await generateReplacement(current, command.text, thread.context?.pageTitle);
      result = await applyChange(target.field, path, replacement, target.selected);
    } else {
      const replacement =
        command.kind === "literal"
          ? command.text
          : await generateReplacement(target.text, command.text, thread.context?.pageTitle);
      result = await replaceText(path, target.text, replacement);
    }

    await setStatus(
      thread.id,
      statusId,
      `✅ Updated \`${result.contentType}.${result.field}\` and published to \`${result.published}\`.\n\n` +
        `Before: ${result.before}\n\nAfter: ${result.after}\n\n` +
        `Reply with another @contentstack instruction to refine, or resolve this thread when you're happy.`
    );
    await react(thread.id, messageId, "✅");
    // The thread stays open so the editor can keep iterating in it or resolve it themselves.
    return { thread: thread.id, status: "updated", field: `${result.contentType}.${result.field}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[comments-bot] thread ${thread.id}:`, message);
    await setStatus(thread.id, statusId, `❌ Could not update: ${message}`);
    await react(thread.id, messageId, "❌");
    return { thread: thread.id, status: "failed", error: message };
  }
}

export async function GET(request: Request) {
  if (!isAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!commentsConfigured()) {
    return Response.json({ error: "VERCEL_API_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID must be set" }, { status: 500 });
  }

  let threads: Thread[];
  try {
    threads = await listUnresolvedThreads();
  } catch (error) {
    // Usually VERCEL_API_TOKEN without access to the team: surface it in the response and logs.
    const message = error instanceof Error ? error.message : String(error);
    console.error("[comments-bot]", message);
    return Response.json({ error: message }, { status: 502 });
  }

  const results = [];
  for (const thread of threads) {
    const result = await handle(thread);
    if (result) results.push(result);
  }
  return Response.json({ checked: threads.length, handled: results });
}
