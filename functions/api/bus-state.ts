import {
  BUS_STALE_AFTER_SECONDS,
  normaliseSiriVm,
  UNKNOWN_BUS_PUNCTUALITY,
} from "../../src/lib/bus";
import { createMockBusState } from "../../src/mocks/bus";
import type {
  BusDirection,
  BusLivery,
  BusMockScenario,
  BusState,
} from "../../src/types/bus";

interface Env {
  BODS_API_KEY?: string;
  BODS_API_URL?: string;
  BUS_MOCK?: string;
  BUS_MOCK_SCENARIO?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
  waitUntil(promise: Promise<unknown>): void;
}

type Fetcher = typeof fetch;

const CACHE_SECONDS = 10;
const UPSTREAM_TIMEOUT_MS = 8_000;
const BUSTIMES_TIMEOUT_MS = 3_000;
const BUSTIMES_FLEET_CACHE_SECONDS = 24 * 60 * 60;
const BUSTIMES_LIVE_CACHE_SECONDS = 30;
const BUSTIMES_FAILURE_CACHE_SECONDS = 60;
const MAX_POSITION_TIME_DIFFERENCE_MS = 90_000;
const DEFAULT_BODS_API_URL = "https://data.bus-data.dft.gov.uk/api/v1/datafeed/";
const BUSTIMES_FLEET_URL =
  "https://bustimes.org/api/vehicles/?operator=CSLB&limit=1000";
// The previous cache held only liveries, without Bustimes' vehicle IDs.
const BUSTIMES_FLEET_CACHE_KEY = new Request(`${BUSTIMES_FLEET_URL}&v=2`);
const BUSTIMES_SERVICE_ID = 76857;
const BUSTIMES_LIVE_URL = `https://bustimes.org/vehicles.json?service=${BUSTIMES_SERVICE_ID}`;
const BUSTIMES_LIVE_CACHE_KEY = new Request(BUSTIMES_LIVE_URL);
const BUSTIMES_HEADERS = {
  Accept: "application/json",
  "User-Agent": "clock-dashboard/1.0",
};
const MAX_LIVERY_COLOURS = 6;
const scenarios = new Set<BusMockScenario>([
  "station",
  "outbound",
  "inbound",
  "stale",
  "untracked",
]);

type UnknownRecord = Record<string, unknown>;
type FleetLookup = Record<string, { vehicleId: number | null; livery: BusLivery | null }>;

function record(value: unknown): UnknownRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : {};
}

function normaliseHexColour(value: string): string | null {
  const match = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (!match) return null;

  const digits = match[1].toLowerCase();
  if (digits.length === 3 || digits.length === 4) {
    return `#${digits
      .slice(0, 3)
      .split("")
      .map((digit) => digit.repeat(2))
      .join("")}`;
  }
  return `#${digits.slice(0, 6)}`;
}

function coloursFromCss(...values: unknown[]): string[] {
  const colours: string[] = [];
  const seen = new Set<string>();

  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const match of value.matchAll(
      /#[0-9a-f]{8}(?![0-9a-f])|#[0-9a-f]{6}(?![0-9a-f])|#[0-9a-f]{4}(?![0-9a-f])|#[0-9a-f]{3}(?![0-9a-f])/gi,
    )) {
      const colour = normaliseHexColour(match[0]);
      if (!colour || seen.has(colour)) continue;
      seen.add(colour);
      colours.push(colour);
      if (colours.length === MAX_LIVERY_COLOURS) return colours;
    }
  }

  return colours;
}

function gradientAngle(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const match = /linear-gradient\(\s*(-?\d+(?:\.\d+)?)deg\s*,/i.exec(value);
    if (!match) continue;
    const angle = Number(match[1]);
    if (Number.isFinite(angle)) return ((angle % 360) + 360) % 360;
  }
  return 90;
}

function normaliseLiveryName(value: unknown) {
  if (typeof value !== "string") return "";
  return value
    .split("")
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || (code >= 127 && code <= 159) ? " " : character;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function normaliseLivery(value: unknown): BusLivery | null {
  const source = record(value);
  const colours = coloursFromCss(source.left, source.right);
  if (colours.length === 0) return null;

  const id = typeof source.id === "number" ? source.id : null;
  const rawName = normaliseLiveryName(source.name);
  return {
    id: id !== null && Number.isSafeInteger(id) && id >= 0 ? id : null,
    name: rawName ? rawName.slice(0, 120) : null,
    colours,
    angleDegrees: gradientAngle(source.left, source.right),
  };
}

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

export function normaliseBustimesFleet(value: unknown): FleetLookup {
  const results = record(value).results;
  if (!Array.isArray(results)) return {};

  const lookup = Object.create(null) as FleetLookup;
  const ambiguous = new Set<string>();
  for (const result of results) {
    const vehicle = record(result);
    const fleetCode =
      typeof vehicle.fleet_code === "string" ||
      typeof vehicle.fleet_code === "number"
        ? String(vehicle.fleet_code).trim().toUpperCase()
        : "";
    if (!fleetCode) continue;

    const vehicleId = positiveId(vehicle.id);
    const livery = normaliseLivery(vehicle.livery);
    if (vehicleId === null && livery === null) continue;

    const existing = lookup[fleetCode];
    if (existing?.vehicleId && vehicleId && existing.vehicleId !== vehicleId) {
      ambiguous.add(fleetCode);
    }
    lookup[fleetCode] = {
      vehicleId: ambiguous.has(fleetCode) ? null : existing?.vehicleId ?? vehicleId,
      livery: existing?.livery ?? livery,
    };
  }
  return lookup;
}

function availableEdgeCache(): Cache | null {
  return typeof caches === "undefined"
    ? null
    : (caches as CacheStorage & { default?: Cache }).default ?? null;
}

async function readBustimesCache(key: Request): Promise<unknown> {
  try {
    const cached = await availableEdgeCache()?.match(key);
    return cached ? await cached.json() : undefined;
  } catch {
    return undefined;
  }
}

async function writeBustimesCache(key: Request, value: unknown, seconds: number) {
  try {
    await availableEdgeCache()?.put(
      key,
      Response.json(value, { headers: { "Cache-Control": `public, max-age=${seconds}` } }),
    );
  } catch {
    // Bustimes cache failures must not affect bus tracking.
  }
}

async function fetchFleetLookup(fetcher: Fetcher, signal: AbortSignal): Promise<FleetLookup> {
  const cached = await readBustimesCache(BUSTIMES_FLEET_CACHE_KEY);
  if (Array.isArray(record(cached).results)) return normaliseBustimesFleet(cached);

  try {
    const response = await fetcher(BUSTIMES_FLEET_URL, { headers: BUSTIMES_HEADERS, signal });
    if (!response.ok) return {};
    const data: unknown = await response.json();
    if (!Array.isArray(record(data).results)) return {};
    const lookup = normaliseBustimesFleet(data);
    await writeBustimesCache(
      BUSTIMES_FLEET_CACHE_KEY,
      {
        results: Object.entries(lookup).map(([fleet_code, { vehicleId, livery }]) => ({
          id: vehicleId,
          fleet_code,
          livery: livery
            ? {
                id: livery.id,
                name: livery.name,
                left: `linear-gradient(${livery.angleDegrees}deg,${livery.colours.join(",")})`,
              }
            : null,
        })),
      },
      BUSTIMES_FLEET_CACHE_SECONDS,
    );
    return lookup;
  } catch {
    return {};
  }
}

function timingBackoffSeconds(response: Response, now: Date) {
  const retryAfter = response.headers.get("Retry-After")?.trim() ?? "";
  const seconds = /^\d+$/.test(retryAfter)
    ? Number(retryAfter)
    : Math.ceil((Date.parse(retryAfter) - now.getTime()) / 1_000);
  return Number.isFinite(seconds)
    ? Math.max(BUSTIMES_FAILURE_CACHE_SECONDS, seconds)
    : BUSTIMES_FAILURE_CACHE_SECONDS;
}

async function fetchBustimesLive(
  fetcher: Fetcher,
  signal: AbortSignal,
  now: Date,
): Promise<unknown[]> {
  const cached = await readBustimesCache(BUSTIMES_LIVE_CACHE_KEY);
  if (Array.isArray(cached)) return cached;

  let seconds = BUSTIMES_FAILURE_CACHE_SECONDS;
  try {
    const response = await fetcher(BUSTIMES_LIVE_URL, { headers: BUSTIMES_HEADERS, signal });
    if (response.ok) {
      const rows: unknown = await response.json();
      if (Array.isArray(rows)) {
        await writeBustimesCache(BUSTIMES_LIVE_CACHE_KEY, rows, BUSTIMES_LIVE_CACHE_SECONDS);
        return rows;
      }
    } else {
      seconds = timingBackoffSeconds(response, now);
    }
  } catch {
    // Back off after a failed request instead of retrying on every dashboard poll.
  }
  await writeBustimesCache(BUSTIMES_LIVE_CACHE_KEY, [], seconds);
  return [];
}

function fleetCode(vehicleId: string): string | null {
  const normalized = vehicleId.trim().toUpperCase();
  if (!normalized) return null;
  const match = /^CSLB-(.+)$/.exec(normalized);
  return match?.[1]?.trim() || normalized;
}

function bustimesDirection(value: unknown): BusDirection {
  if (typeof value !== "string") return null;
  const destination = value.replace(/_/g, " ").toLowerCase();
  if (destination.includes("high wycombe")) return "inbound";
  if (["windsor", "maidenhead", "bourne end"].some((place) => destination.includes(place))) {
    return "outbound";
  }
  return null;
}

function bustimesPunctuality(
  state: BusState,
  lookup: FleetLookup,
  rows: unknown[],
  now: Date,
): BusState["punctuality"] {
  const code = state.vehicle.id && fleetCode(state.vehicle.id);
  const vehicleId = code ? lookup[code]?.vehicleId : null;
  const bodsTime = Date.parse(state.tracking.recordedAt ?? "");
  if (!vehicleId || !Number.isFinite(bodsTime)) return UNKNOWN_BUS_PUNCTUALITY;

  const matches = rows.map(record).filter((row) => {
    if (
      row.id !== vehicleId ||
      row.service_id !== BUSTIMES_SERVICE_ID ||
      record(row.service).line_name !== "37" ||
      !positiveId(row.journey_id) ||
      typeof row.datetime !== "string" ||
      !/(?:Z|[+-]\d{2}:\d{2})$/i.test(row.datetime)
    ) {
      return false;
    }

    const recordedAt = Date.parse(row.datetime);
    return (
      Math.abs(now.getTime() - recordedAt) < BUS_STALE_AFTER_SECONDS * 1_000 &&
      Math.abs(bodsTime - recordedAt) <= MAX_POSITION_TIME_DIFFERENCE_MS
    );
  });
  if (matches.length !== 1) return UNKNOWN_BUS_PUNCTUALITY;

  const { delay, destination } = matches[0];
  const direction = bustimesDirection(destination);
  if (direction && state.service.direction && direction !== state.service.direction) {
    return UNKNOWN_BUS_PUNCTUALITY;
  }
  if (typeof delay !== "number" || !Number.isFinite(delay)) return UNKNOWN_BUS_PUNCTUALITY;
  if (Math.abs(delay) <= 60) return { status: "on_time", deviationMinutes: 0 };

  const minutes = Math.round(Math.abs(delay) / 60);
  return {
    status: delay > 0 ? "late" : "early",
    deviationMinutes: delay > 0 ? minutes : -minutes,
  };
}

async function enrichWithBustimes(state: BusState, fetcher: Fetcher, now: Date): Promise<BusState> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), BUSTIMES_TIMEOUT_MS);
  try {
    const [lookup, rows] = await Promise.all([
      fetchFleetLookup(fetcher, controller.signal),
      state.status === "ready" && state.vehicle.id
        ? fetchBustimesLive(fetcher, controller.signal, now)
        : [],
    ]);
    return {
      ...state,
      routeVehicles: state.routeVehicles.map((vehicle) => {
        const code = fleetCode(vehicle.id);
        return { ...vehicle, livery: code ? lookup[code]?.livery ?? null : null };
      }),
      punctuality: bustimesPunctuality(state, lookup, rows, now),
    };
  } finally {
    clearTimeout(timeout);
  }
}

function mockScenario(value: string | null | undefined): BusMockScenario {
  return value && scenarios.has(value as BusMockScenario)
    ? (value as BusMockScenario)
    : "station";
}

function jsonResponse(body: unknown, status = 200, cacheControl = "no-store") {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": cacheControl,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

export async function fetchBusState(
  env: Env,
  fetcher: Fetcher = fetch,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  now = new Date(),
  requestedScenario?: string | null,
) {
  if (env.BUS_MOCK === "true") {
    return createMockBusState(
      mockScenario(requestedScenario || env.BUS_MOCK_SCENARIO),
      now,
    );
  }
  if (!env.BODS_API_KEY) throw new Error("Bus configuration is incomplete");

  const url = new URL(env.BODS_API_URL || DEFAULT_BODS_API_URL);
  url.searchParams.set("api_key", env.BODS_API_KEY);
  url.searchParams.set("operatorRef", "CSLB");
  url.searchParams.set("lineRef", "37");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetcher(url, {
      headers: { Accept: "application/xml, text/xml;q=0.9" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("Bus provider rejected the request");
    const state = normaliseSiriVm(await response.text(), now);
    if (state.routeVehicles.length === 0) return state;
    return await enrichWithBustimes(state, fetcher, now);
  } finally {
    clearTimeout(timeout);
  }
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const requestUrl = new URL(context.request.url);
  const scenario = requestUrl.searchParams.get("scenario");
  const isMock = context.env.BUS_MOCK === "true";
  const canonicalCacheKey = new Request(`${requestUrl.origin}/api/bus-state`);
  const edgeCache = (caches as CacheStorage & { default: Cache }).default;

  if (!isMock) {
    const cached = await edgeCache.match(canonicalCacheKey);
    if (cached) return cached;
  }

  try {
    const state = await fetchBusState(
      context.env,
      fetch,
      UPSTREAM_TIMEOUT_MS,
      new Date(),
      scenario,
    );
    const response = jsonResponse(
      state,
      200,
      `public, max-age=${CACHE_SECONDS}, stale-while-revalidate=30`,
    );
    if (!isMock) {
      context.waitUntil(edgeCache.put(canonicalCacheKey, response.clone()));
    }
    return response;
  } catch {
    return jsonResponse({ error: "bus_unavailable" }, 502);
  }
}
