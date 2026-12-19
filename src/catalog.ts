import { BIQ_API_BASE, DEFAULT_CATALOG_TTL_MS } from "./constants.js";
import type { CatalogPayload, CatalogResource } from "./types.js";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_QUERY_VALUE_RE = /^[A-Za-z0-9._:,%+\-\s]{1,2000}$/;

export function parseUsdPriceString(price: string): number {
  if (!price || price.toLowerCase() === "free") return 0;
  const cleaned = price.replace(/[^0-9.]/g, "");
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Fetches and caches the live Blockchain IQ x402 catalog and builds strictly
 * origin-pinned resource URLs so an agent cannot redirect paid calls elsewhere.
 */
export class CatalogClient {
  private readonly apiBaseUrl: string;
  private readonly baseOrigin: string;
  private readonly basePathPrefix: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private cached: { fetchedAt: number; catalog: CatalogPayload } | null = null;

  constructor(options?: {
    apiBaseUrl?: string;
    fetchImpl?: typeof globalThis.fetch;
    ttlMs?: number;
    timeoutMs?: number;
  }) {
    const rawBase = (options?.apiBaseUrl ?? BIQ_API_BASE).replace(/\/+$/, "");
    const parsed = new URL(rawBase);
    if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new Error(`Refusing non-HTTPS BIQ API base URL: ${rawBase}`);
    }
    this.apiBaseUrl = rawBase;
    this.baseOrigin = parsed.origin;
    this.basePathPrefix = parsed.pathname.replace(/\/+$/, "");
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.ttlMs = options?.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.timeoutMs = options?.timeoutMs ?? 20_000;
  }

  async getCatalog(forceRefresh = false): Promise<CatalogPayload> {
    if (!forceRefresh && this.cached && Date.now() - this.cached.fetchedAt < this.ttlMs) {
      return this.cached.catalog;
    }

    const res = await this.fetchImpl(this.apiBaseUrl, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch BIQ x402 catalog: HTTP ${res.status}`);
    }

    const raw = (await res.json()) as Partial<CatalogPayload>;
    if (!raw || !Array.isArray(raw.data)) {
      throw new Error("Malformed BIQ catalog payload: missing data array");
    }

    const normalized: CatalogPayload = {
      source: raw.source ?? "Blockchain IQ",
      x402Version: raw.x402Version ?? 2,
      network: raw.network ?? "eip155:8453",
      networkName: raw.networkName ?? "base",
      asset: raw.asset ?? "USDC",
      priceClasses: raw.priceClasses ?? {},
      data: raw.data.map((item) => ({
        ...item,
        priceUsd: parseUsdPriceString(item.price),
        free: item.priceClass === "free" || item.price === "free",
      })),
    };

    this.cached = { fetchedAt: Date.now(), catalog: normalized };
    return normalized;
  }

  async listResources(filters?: {
    query?: string;
    maxPriceUsd?: number;
    freeOnly?: boolean;
  }): Promise<CatalogResource[]> {
    const catalog = await this.getCatalog();
    const q = filters?.query?.trim().toLowerCase();
    return catalog.data.filter((item) => {
      if (filters?.freeOnly && !item.free) return false;
      if (typeof filters?.maxPriceUsd === "number" && item.priceUsd > filters.maxPriceUsd) return false;
      if (q) {
        const hay = `${item.id} ${item.path} ${item.title} ${item.description}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  /**
   * Resolves a catalog resource by `id` (e.g. `brief`, `network`, `research-coin`)
   * or relative catalog path (`/api/x402/v1/brief` or `brief`), substitutes path
   * parameters safely, appends validated query params, and asserts origin pinning.
   */
  async buildResourceUrl(
    resourceIdOrPath: string,
    pathParams?: Record<string, string>,
    queryParams?: Record<string, string | number | boolean>
  ): Promise<{ url: string; resource: CatalogResource }> {
    const trimmed = resourceIdOrPath.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.includes("..") || trimmed.includes("\\")) {
      throw new Error(`Unsafe or invalid resource identifier: "${resourceIdOrPath}"`);
    }

    const catalog = await this.getCatalog();
    const normalizedInput = trimmed.replace(/^\/+/, "");
    const found = catalog.data.find((item) => {
      if (item.id === trimmed) return true;
      const itemPathNoApi = item.path.replace(/^\/api\/x402\/v1\/?/, "");
      return item.path === trimmed || itemPathNoApi === normalizedInput;
    });

    if (!found) {
      throw new Error(`Unknown BIQ catalog resource: "${resourceIdOrPath}"`);
    }

    let relativePath = found.path.replace(/^\/api\/x402\/v1/, "");
    if (!relativePath.startsWith("/")) {
      relativePath = `/${relativePath}`;
    }
    if (relativePath === "/") {
      relativePath = "";
    }

    // Substitute {param} placeholders strictly using safe single-segment tokens.
    relativePath = relativePath.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, paramName: string) => {
      const value = pathParams?.[paramName];
      if (!value || typeof value !== "string" || !SAFE_SEGMENT_RE.test(value)) {
        throw new Error(
          `Missing or unsafe path parameter "${paramName}" for resource "${found.id}"`
        );
      }
      return encodeURIComponent(value);
    });

    const target = new URL(`${this.baseOrigin}${this.basePathPrefix}${relativePath}`);
    this.assertOriginPinned(target);

    if (queryParams) {
      for (const [key, rawVal] of Object.entries(queryParams)) {
        if (rawVal === undefined || rawVal === null) continue;
        if (!/^[A-Za-z0-9_]{1,48}$/.test(key)) {
          throw new Error(`Invalid query parameter name: "${key}"`);
        }
        const strVal = String(rawVal);
        if (!SAFE_QUERY_VALUE_RE.test(strVal)) {
          throw new Error(`Unsafe query parameter value for "${key}"`);
        }
        target.searchParams.set(key, strVal);
      }
    }

    return { url: target.toString(), resource: found };
  }

  assertOriginPinned(urlOrString: URL | string): void {
    const u = typeof urlOrString === "string" ? new URL(urlOrString) : urlOrString;
    if (u.origin !== this.baseOrigin) {
      throw new Error(`Origin mismatch: expected ${this.baseOrigin}, got ${u.origin}`);
    }
    if (!u.pathname.startsWith(this.basePathPrefix)) {
      throw new Error(`Path mismatch: expected prefix ${this.basePathPrefix}, got ${u.pathname}`);
    }
  }
}
