import { localDateKey } from "../../src/lib/formatters";
import { normaliseOpenWeather } from "../../src/lib/weather";
import { createMockDashboardState } from "../../src/mocks/dashboard";
import { DASHBOARD_STATE_VERSION } from "../../src/types/dashboard";

interface Env {
  OPENWEATHER_API_KEY?: string;
  WEATHER_LAT?: string;
  WEATHER_LON?: string;
  WEATHER_LOCATION_NAME?: string;
  DISPLAY_TIMEZONE?: string;
  WEATHER_UNITS?: string;
  WEATHER_MOCK?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
  waitUntil(promise: Promise<unknown>): void;
}

type Fetcher = typeof fetch;

const CACHE_SECONDS = 600;
const UPSTREAM_TIMEOUT_MS = 8_000;
const DAILY_TIMELINE_LOOKBACK_SECONDS = 36 * 60 * 60;
const DEFAULT_TIMEZONE = "Europe/London";

function jsonResponse(body: unknown, status = 200, cacheControl = "no-store"): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": cacheControl,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function requiredEnvironment(env: Env) {
  const latitude = Number(env.WEATHER_LAT);
  const longitude = Number(env.WEATHER_LON);
  const units = env.WEATHER_UNITS || "metric";
  if (
    !env.OPENWEATHER_API_KEY ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    !env.WEATHER_LOCATION_NAME ||
    units !== "metric"
  ) {
    throw new Error("Weather configuration is incomplete");
  }

  return {
    apiKey: env.OPENWEATHER_API_KEY,
    latitude,
    longitude,
    locationName: env.WEATHER_LOCATION_NAME,
    timezone: env.DISPLAY_TIMEZONE || DEFAULT_TIMEZONE,
    units,
  };
}

async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    throw new Error("Weather provider rejected the request");
  }
  return response.json();
}

async function fetchDailyTimeline(
  fetcher: Fetcher,
  query: URLSearchParams,
  now: Date,
  signal: AbortSignal,
): Promise<unknown> {
  const dailyQuery = new URLSearchParams(query);
  dailyQuery.set(
    "start",
    String(Math.floor(now.getTime() / 1000) - DAILY_TIMELINE_LOOKBACK_SECONDS),
  );
  try {
    return await responseJson(
      await fetcher(`https://api.openweathermap.org/data/4.0/onecall/timeline/1day?${dailyQuery}`, {
        signal,
      }),
    );
  } catch {
    // Daily highs/lows are optional and must not take current weather offline.
    return null;
  }
}

export async function fetchDashboardState(
  env: Env,
  fetcher: Fetcher = fetch,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  now = new Date(),
) {
  if (env.WEATHER_MOCK === "true") {
    return createMockDashboardState(now);
  }

  const configuration = requiredEnvironment(env);
  const query = new URLSearchParams({
    lat: String(configuration.latitude),
    lon: String(configuration.longitude),
    appid: configuration.apiKey,
    units: configuration.units,
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const [current, forecast, daily] = await Promise.all([
      fetcher(`https://api.openweathermap.org/data/2.5/weather?${query}`, {
        signal: controller.signal,
      }).then(responseJson),
      fetcher(`https://api.openweathermap.org/data/2.5/forecast?${query}`, {
        signal: controller.signal,
      }).then(responseJson),
      fetchDailyTimeline(fetcher, query, now, controller.signal),
    ]);

    return normaliseOpenWeather(
      current,
      forecast,
      daily,
      {
        locationName: configuration.locationName,
        timezone: configuration.timezone,
      },
      now,
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const now = new Date();
  try {
    const cacheUrl = new URL("/api/state", context.request.url);
    cacheUrl.searchParams.set("v", String(DASHBOARD_STATE_VERSION));
    cacheUrl.searchParams.set(
      "day",
      localDateKey(now, context.env.DISPLAY_TIMEZONE || DEFAULT_TIMEZONE),
    );
    const canonicalCacheKey = new Request(cacheUrl);
    const edgeCache = (caches as CacheStorage & { default: Cache }).default;

    if (context.env.WEATHER_MOCK !== "true") {
      const cached = await edgeCache.match(canonicalCacheKey);
      if (cached) {
        return cached;
      }
    }

    const state = await fetchDashboardState(context.env, fetch, UPSTREAM_TIMEOUT_MS, now);
    const response = jsonResponse(
      state,
      200,
      `public, max-age=${CACHE_SECONDS}, stale-while-revalidate=3600`,
    );

    if (context.env.WEATHER_MOCK !== "true") {
      context.waitUntil(edgeCache.put(canonicalCacheKey, response.clone()));
    }
    return response;
  } catch {
    return jsonResponse({ error: "weather_unavailable" }, 502);
  }
}
