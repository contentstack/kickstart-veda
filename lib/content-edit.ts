import { revalidatePath } from "next/cache";
import { getCategory, getHeader, getPage, getProduct, getProductLine } from "@/lib/contentstack";
import { getEntry, managementConfigured, publishEntry, updateEntry, type Json } from "@/lib/management";

// Shared by the Vercel Toolbar command (app/api/contentstack/update-text) and the
// comments bot (app/api/contentstack/comments-bot): finds the entry field that
// contains a piece of text shown on a page, replaces it through the Management API,
// publishes the entry, and revalidates the page so it re-renders.

export class ContentEditError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message);
  }
}

// One field of one entry: what a data-cslp tag identifies.
export type FieldTarget = {
  contentType: string;
  uid: string;
  locale: string;
  path: (string | number)[];
};

type Match = FieldTarget & { value: string };

// Parses "content_type.entry_uid.locale.field.path" from a data-cslp attribute
// (added by addEditableTags in lib/contentstack.ts).
export function parseFieldTag(tag: string): FieldTarget | undefined {
  const [contentType, uid, locale, ...rest] = tag.split(".");
  if (!contentType || !uid || !locale || !rest.length) return undefined;
  return { contentType, uid, locale, path: rest.map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg)) };
}

export type ContentEditResult = {
  contentType: string;
  uid: string;
  field: string;
  before: string;
  after: string;
  published: string;
};

// Entries rendered on a URL: the page entry for the route plus the header.
async function entriesFor(url: string): Promise<{ contentType: string; entry: unknown }[]> {
  const segments = url.split("/").filter(Boolean);
  const quiet = <T,>(load: Promise<T>) => load.catch(() => undefined); // upstream fetchers throw on not found
  let main: { contentType: string; entry: unknown };

  if (segments[0] === "category" && segments.length === 2) {
    main = { contentType: "category", entry: await quiet(getCategory(url)) };
  } else if (segments[0] === "products" && segments.length === 2) {
    main = { contentType: "product_line", entry: await quiet(getProductLine(url)) };
  } else if (segments[0] === "products" && segments.length === 3) {
    main = { contentType: "product", entry: await quiet(getProduct(url)) };
  } else {
    main = { contentType: "page", entry: await quiet(getPage(url)) };
  }

  const header = await quiet(getHeader());
  return [main, ...(header ? [{ contentType: "header", entry: header.header }] : [])].filter((e) => e.entry);
}

// Walks a CDA entry and collects every string field containing `needle`. A referenced
// entry (an object with uid and _content_type_uid) becomes the owner of the fields
// below it, so the path stays relative to the entry we will update.
function findMatches(root: unknown, rootType: string, needle: string): Match[] {
  const matches: Match[] = [];

  const walk = (value: unknown, owner: Omit<Match, "path" | "value">, path: (string | number)[]) => {
    if (typeof value === "string") {
      if (value.includes(needle)) matches.push({ ...owner, path, value });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, owner, [...path, index]));
      return;
    }
    if (!value || typeof value !== "object") return;

    const obj = value as Json;
    let nextOwner = owner;
    let nextPath = path;
    if (path.length && typeof obj.uid === "string" && typeof obj._content_type_uid === "string") {
      nextOwner = {
        contentType: obj._content_type_uid,
        uid: obj.uid,
        locale: (obj.locale as string) || owner.locale,
      };
      nextPath = [];
    }

    for (const [key, child] of Object.entries(obj)) {
      if (key.startsWith("_") || key === "$" || key === "uid" || key === "url" || key === "publish_details" || key === "ACL") continue;
      walk(child, nextOwner, [...nextPath, key]);
    }
  };

  const entry = root as Json;
  if (!entry || typeof entry.uid !== "string") return matches;

  walk(entry, { contentType: rootType, uid: entry.uid, locale: (entry.locale as string) || "en-us" }, []);
  return matches;
}

function getAt(obj: unknown, path: (string | number)[]) {
  return path.reduce<unknown>((cur, key) => (cur as Json | unknown[] | undefined)?.[key as never], obj);
}

function setAt(obj: unknown, path: (string | number)[], value: unknown) {
  const parent = getAt(obj, path.slice(0, -1)) as Json | unknown[] | undefined;
  if (!parent) throw new ContentEditError(`Field ${path.join(".")} not found in the entry`, 502);
  (parent as Json)[path[path.length - 1] as string] = value;
}

// Finds the single field on `url` whose value contains `selected`.
export async function locateText(url: string, selected: string): Promise<Match> {
  const roots = await entriesFor(url);

  // A referenced entry can appear several times on one page (header, lists, cards);
  // the same field in the same entry counts once.
  const seen = new Set<string>();
  const matches = roots
    .flatMap(({ contentType, entry }) => findMatches(entry, contentType, selected))
    .filter((m) => {
      const key = `${m.contentType}|${m.uid}|${m.path.join(".")}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  // Prefer a field that is exactly the selection (a title) over one that only contains it.
  const exact = matches.filter((m) => m.value.trim() === selected);
  const candidates = exact.length ? exact : matches;

  if (!candidates.length) {
    throw new ContentEditError(`No field on ${url} contains "${selected}"`, 404);
  }
  if (candidates.length > 1) {
    const where = candidates.map((m) => `${m.contentType}.${m.uid}.${m.path.join(".")}`).join(", ");
    throw new ContentEditError(
      `"${selected}" appears in ${candidates.length} fields (${where}). Select a longer, unique piece of text.`,
      409
    );
  }
  return candidates[0];
}

// Updates one field, publishes the entry, and expires the cache. When `selected` is
// given and occurs in the field, only that part is replaced; otherwise the whole value.
export async function applyChange(
  target: FieldTarget,
  url: string,
  replacement: string,
  selected?: string
): Promise<ContentEditResult> {
  if (!managementConfigured()) throw new ContentEditError("CONTENTSTACK_MANAGEMENT_TOKEN is not set", 500);
  const environment = process.env.NEXT_PUBLIC_CONTENTSTACK_ENVIRONMENT as string;

  // Read through the Management API so we update the latest version, not the cached copy.
  const entry = await getEntry(target.contentType, target.uid, target.locale);
  const current = getAt(entry, target.path);
  if (typeof current !== "string") {
    throw new ContentEditError(`Field ${target.path.join(".")} is not a text field (${typeof current})`, 400);
  }
  if (selected && !current.includes(selected)) {
    throw new ContentEditError(
      `Field ${target.path.join(".")} changed in Contentstack since this page was rendered. Reload and try again.`,
      409
    );
  }

  const next = selected && selected !== current ? current.replace(selected, replacement) : replacement;
  if (next === current) throw new ContentEditError("The text did not change", 400);
  setAt(entry, target.path, next);

  await updateEntry(target.contentType, target.uid, target.locale, entry);
  await publishEntry(target.contentType, target.uid, target.locale, environment);

  // Pages are static with ISR (see `revalidate` in app/**/page.tsx): regenerate the
  // edited route now. Header text appears on every page, so revalidate the whole tree.
  if (target.contentType === "header") revalidatePath("/", "layout");
  else revalidatePath(url);
  console.log(`[content-edit] ${target.contentType}.${target.uid}.${target.path.join(".")}: "${current}" -> "${next}"`);

  return {
    contentType: target.contentType,
    uid: target.uid,
    field: target.path.join("."),
    before: current,
    after: next,
    published: environment,
  };
}

// Current value of a field, from the Management API.
export async function readField(target: FieldTarget): Promise<string> {
  const entry = await getEntry(target.contentType, target.uid, target.locale);
  const value = getAt(entry, target.path);
  if (typeof value !== "string") {
    throw new ContentEditError(`Field ${target.path.join(".")} is not a text field (${typeof value})`, 400);
  }
  return value;
}

// Finds the field containing `selected` on `url` by text and replaces it.
export async function replaceText(url: string, selected: string, replacement: string): Promise<ContentEditResult> {
  selected = selected.trim();
  if (!selected) throw new ContentEditError("No text selected", 400);
  if (selected === replacement.trim()) throw new ContentEditError("The text did not change", 400);

  const match = await locateText(url, selected);
  return applyChange(match, url, replacement, selected);
}
