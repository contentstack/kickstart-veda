// Server-only module: import it from route handlers and server components only.
import { getContentstackEndpoint, type ContentstackEndpoints } from "@contentstack/utils";

// Contentstack Content Management API (CMA) client for the toolbar edit command.
// Server-only: it uses CONTENTSTACK_MANAGEMENT_TOKEN, which must never reach the browser.
// Docs: https://www.contentstack.com/docs/developers/apis/content-management-api

const region = process.env.NEXT_PUBLIC_CONTENTSTACK_REGION || "NA";
// Third argument false: keep the https:// prefix, unlike lib/stack.ts which needs bare hosts.
const endpoints = getContentstackEndpoint(region, "", false) as ContentstackEndpoints;

const baseUrl = (
  process.env.CONTENTSTACK_MANAGEMENT_HOST || (endpoints.contentManagement as string)
).replace(/\/$/, "");

export const managementConfigured = () =>
  !!process.env.CONTENTSTACK_MANAGEMENT_TOKEN && !!process.env.NEXT_PUBLIC_CONTENTSTACK_API_KEY;

export type Json = Record<string, unknown>;

async function cma<T = Json>(path: string, init: RequestInit & { query?: Record<string, string> } = {}) {
  const url = new URL(`${baseUrl}/v3${path}`);
  Object.entries(init.query ?? {}).forEach(([k, v]) => url.searchParams.set(k, v));

  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      api_key: process.env.NEXT_PUBLIC_CONTENTSTACK_API_KEY as string,
      authorization: process.env.CONTENTSTACK_MANAGEMENT_TOKEN as string,
      ...init.headers,
    },
  });

  const body = (await response.json().catch(() => ({}))) as T & { error_message?: string; errors?: unknown };
  if (!response.ok) {
    const detail = body.errors ? ` ${JSON.stringify(body.errors)}` : "";
    throw new Error(
      `Contentstack ${init.method ?? "GET"} ${path} failed (${response.status}): ${body.error_message ?? "unknown error"}${detail}`
    );
  }
  return body;
}

export async function getEntry(contentType: string, uid: string, locale: string) {
  const { entry } = await cma<{ entry: Json }>(`/content_types/${contentType}/entries/${uid}`, {
    query: { locale },
  });
  return entry;
}

// Keys the CMA returns on GET but does not accept on PUT.
const systemKeys = new Set([
  "uid",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
  "_version",
  "_in_progress",
  "ACL",
  "publish_details",
  "locale",
  "_content_type_uid",
  "_rules",
  "_embedded_items",
]);

// Rewrites a CMA entry so it can be sent back with PUT: strips top-level system
// fields and collapses expanded asset objects to their uid.
export function toUpdatePayload(value: unknown, top = true): unknown {
  if (Array.isArray(value)) return value.map((item) => toUpdatePayload(item, false));
  if (!value || typeof value !== "object") return value;

  const obj = value as Json;
  if (!top && typeof obj.uid === "string" && typeof obj.filename === "string") return obj.uid; // asset

  return Object.fromEntries(
    Object.entries(obj)
      .filter(([key]) => !(top && systemKeys.has(key)))
      .map(([key, child]) => [key, toUpdatePayload(child, false)])
  );
}

export async function updateEntry(contentType: string, uid: string, locale: string, entry: Json) {
  const result = await cma<{ entry: Json }>(`/content_types/${contentType}/entries/${uid}`, {
    method: "PUT",
    query: { locale },
    body: JSON.stringify({ entry: toUpdatePayload(entry) }),
  });
  return result.entry;
}

export async function publishEntry(contentType: string, uid: string, locale: string, environment: string) {
  return cma(`/content_types/${contentType}/entries/${uid}/publish`, {
    method: "POST",
    body: JSON.stringify({ entry: { environments: [environment], locales: [locale] } }),
  });
}
