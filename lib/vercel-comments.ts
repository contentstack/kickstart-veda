// Vercel Toolbar comments (Threads API) client for the comments bot.
// Server-only: uses VERCEL_API_TOKEN. Same endpoints the `vercel comments` CLI uses:
// https://github.com/vercel/vercel/tree/main/packages/cli/src/commands/comments

export type CommentActor = { type: "user" | "app"; id: string; username?: string; name?: string };

export type CommentMessage = {
  id: string;
  text: string;
  timestamp: number;
  author: CommentActor;
};

export type ThreadContext = {
  path?: string;
  pageTitle?: string;
  selection?: string;
  selector?: string;
  href?: string;
  frameworkContext?: string;
};

export type Thread = {
  id: string;
  resolved: boolean;
  projectId: string;
  branch?: string | null;
  messageCount: number;
  messages: CommentMessage[];
  context?: ThreadContext;
  webUrl?: string;
};

const config = () => ({
  token: process.env.VERCEL_API_TOKEN,
  teamId: process.env.VERCEL_TEAM_ID,
  projectId: process.env.VERCEL_PROJECT_ID,
});

export const commentsConfigured = () => {
  const { token, teamId, projectId } = config();
  return !!token && !!teamId && !!projectId;
};

async function api<T>(path: string, init: RequestInit & { query?: Record<string, string> } = {}): Promise<T> {
  const { token, teamId } = config();
  const url = new URL(`https://api.vercel.com/toolbar${path}`);
  url.searchParams.set("teamId", teamId as string);
  Object.entries(init.query ?? {}).forEach(([k, v]) => url.searchParams.set(k, v));

  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  });
  const body = (await response.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  if (!response.ok) {
    throw new Error(`Vercel ${init.method ?? "GET"} ${path} failed (${response.status}): ${body.error?.message ?? "unknown error"}`);
  }
  return body;
}

export async function listUnresolvedThreads(limit = 50) {
  const { projectId } = config();
  const result = await api<{ threads: Thread[] }>("/threads", {
    query: { projectId: projectId as string, status: "unresolved", limit: String(limit) },
  });
  return result.threads;
}

export function getThread(threadId: string) {
  return api<Thread>(`/threads/${encodeURIComponent(threadId)}`);
}

export function replyToThread(threadId: string, markdown: string) {
  return api<CommentMessage>(`/threads/${encodeURIComponent(threadId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ markdown }),
  });
}

export function resolveThread(threadId: string) {
  return api<Thread>(`/threads/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    body: JSON.stringify({ resolved: true }),
  });
}

// Emoji reaction on one message, by emoji character or short name ("eyes").
export function addReaction(threadId: string, messageId: string, emoji: string) {
  return api<CommentMessage>(
    `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/reactions`,
    { method: "POST", body: JSON.stringify({ emoji }) }
  );
}

// Edits one of our own messages in place (used to turn "On it" into the result).
export function updateMessage(threadId: string, messageId: string, markdown: string) {
  return api<CommentMessage>(
    `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`,
    { method: "PATCH", body: JSON.stringify({ markdown }) }
  );
}
