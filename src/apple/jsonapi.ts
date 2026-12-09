/**
 * Helpers for App Store Connect's JSON:API responses.
 *
 * Every answer is an envelope:
 *   { "data": <resource or array of resources>, "included": [...], "links": { "next": "..." },
 *     "meta": { "paging": { "total": 120, "limit": 50 } } }
 * and every resource looks like
 *   { "type": "apps", "id": "1234567890", "attributes": { ... }, "relationships": { "build": { "data": { "type": "builds", "id": "..." } } } }
 *
 * The "relationships" and "links" blocks are mostly self-referencing URLs that
 * would swamp the model's context, so tools flatten each resource to
 * { id, ...attributes } and pick related IDs out explicitly when they matter.
 * (Shapes adapted from mgcrea/mcp-appstore-connect, MIT; see NOTICE.)
 */

export type Rec = Record<string, unknown>;

export interface JsonApiResource {
  type: string;
  id: string;
  attributes?: Rec;
  relationships?: Record<string, { data?: { type: string; id: string } | Array<{ type: string; id: string }> | null; meta?: Rec }>;
}

export interface JsonApiDocument {
  data?: JsonApiResource | JsonApiResource[] | null;
  included?: JsonApiResource[];
  links?: { self?: string; next?: string };
  meta?: { paging?: { total?: number; limit?: number; nextCursor?: string } } & Rec;
}

export const isRecord = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);

const isResource = (value: unknown): value is JsonApiResource => isRecord(value) && typeof value.id === 'string';

/** The single resource of a response, or undefined. */
export function resourceOf(doc: unknown): JsonApiResource | undefined {
  return isRecord(doc) && isResource(doc.data) ? doc.data : undefined;
}

/** The resources of a collection response ([] for anything else). */
export function resourcesOf(doc: unknown): JsonApiResource[] {
  return isRecord(doc) && Array.isArray(doc.data) ? doc.data.filter(isResource) : [];
}

export function attributesOf(resource: JsonApiResource | undefined): Rec {
  return resource && isRecord(resource.attributes) ? resource.attributes : {};
}

/** The ID on the far side of a to-one relationship (which app a build belongs to...). */
export function relatedId(resource: JsonApiResource | undefined, name: string): string | undefined {
  const data = resource?.relationships?.[name]?.data;
  return isRecord(data) && typeof data.id === 'string' ? data.id : undefined;
}

/** The IDs on the far side of a to-many relationship. */
export function relatedIds(resource: JsonApiResource | undefined, name: string): string[] {
  const data = resource?.relationships?.[name]?.data;
  return Array.isArray(data) ? data.filter(isResource).map(d => d.id) : [];
}

/** Every side-loaded ("included") resource of one type. */
export function includedOf(doc: unknown, type: string): JsonApiResource[] {
  return isRecord(doc) && Array.isArray(doc.included) ? doc.included.filter((r): r is JsonApiResource => isResource(r) && r.type === type) : [];
}

/** Side-loaded resources of one type, by ID, so each parent finds its own. */
export function includedIndex(doc: unknown, type: string): Map<string, JsonApiResource> {
  return new Map(includedOf(doc, type).map(r => [r.id, r] as const));
}

/** One resource as { id, ...attributes } (undefined values dropped). */
export function flatten(resource: JsonApiResource | undefined): Rec {
  if (!resource) return {};
  const out: Rec = { id: resource.id };
  for (const [key, value] of Object.entries(attributesOf(resource))) if (value !== undefined) out[key] = value;
  return out;
}

/** Apple's total count for a collection, when it sent one. */
export function pageTotal(doc: unknown): number | undefined {
  const total = isRecord(doc) && isRecord(doc.meta) && isRecord(doc.meta.paging) ? doc.meta.paging.total : undefined;
  return typeof total === 'number' ? total : undefined;
}

/**
 * The opaque cursor of the next page, if there is one. Taken from the
 * "cursor" parameter of links.next (or meta.paging.nextCursor): the client
 * rebuilds the next request itself and never fetches a URL from a response.
 */
export function nextCursor(doc: unknown): string | undefined {
  if (!isRecord(doc)) return undefined;
  const fromMeta = isRecord(doc.meta) && isRecord(doc.meta.paging) ? doc.meta.paging.nextCursor : undefined;
  if (typeof fromMeta === 'string' && fromMeta) return fromMeta;
  const next = isRecord(doc.links) ? doc.links.next : undefined;
  if (typeof next !== 'string') return undefined;
  try {
    return new URL(next).searchParams.get('cursor') ?? undefined;
  } catch {
    return undefined;
  }
}

/** Drop undefined values, so a query never carries "filter[x]=undefined". */
export function compact<T extends Rec>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>;
}
