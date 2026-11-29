// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchDashboardState, onRequestGet } from "../../../functions/api/state";

const weatherEnv = {
  OPENWEATHER_API_KEY: "secret",
  WEATHER_LAT: "51.5",
  WEATHER_LON: "-0.1",
  WEATHER_LOCATION_NAME: "London",
  DISPLAY_TIMEZONE: "Europe/London",
};
const now = new Date("2026-07-29T23:30:00Z");
const dailyPath = "/data/4.0/onecall/timeline/1day";

function providerPayload(now: Date) {
  const start = Math.floor(now.getTime() / 1000);
  return {
    current: {
      dt: start,
      main: {
        temp: 16,
        feels_like: 15,
        humidity: 70,
        temp_max: 18,
        temp_min: 11,
      },
      wind: { speed: 3 },
      weather: [{ id: 800, description: "clear sky" }],
    },
    forecast: {
      list: Array.from({ length: 8 }, (_, index) => ({
        dt: start + (index + 1) * 10_800,
        main: { temp: 16 - index / 2 },
        pop: 0.1,
        weather: [{ id: 800, description: "clear sky" }],
      })),
    },
    daily: {
      data: [{ dt: start, temp: { max: 22.6, min: -1.2 } }],
    },
  };
}

function providerResponse(
  input: string | URL | Request,
  payload: ReturnType<typeof providerPayload>,
) {
  const pathname = new URL(String(input)).pathname;
  if (pathname === dailyPath) return Response.json(payload.daily);
  if (pathname === "/data/2.5/weather") return Response.json(payload.current);
  return Response.json(payload.forecast);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Cloudflare state function", () => {
  it("uses the One Call daily timeline alongside current weather and the three-hour forecast", async () => {
    const payload = providerPayload(now);
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      providerResponse(input, payload),
    );

    const state = await fetchDashboardState(weatherEnv, fetcher, undefined, now);
    const urls = fetcher.mock.calls.map(([input]) => new URL(String(input)));
    expect(urls.map((url) => url.pathname)).toEqual([
      "/data/2.5/weather",
      "/data/2.5/forecast",
      dailyPath,
    ]);
    expect(Object.fromEntries(urls[2].searchParams)).toEqual({
      lat: weatherEnv.WEATHER_LAT,
      lon: weatherEnv.WEATHER_LON,
      appid: weatherEnv.OPENWEATHER_API_KEY,
      units: "metric",
      start: String(now.getTime() / 1000 - 36 * 60 * 60),
    });
    expect(state.version).toBe(3);
    expect(state.weather.current).toMatchObject({
      temperatureC: 16,
      highTemperatureC: 22.6,
      lowTemperatureC: -1.2,
    });
    expect(state.weather.forecast).toHaveLength(8);
    expect(JSON.stringify(state)).not.toContain("secret");
  });

  it("keeps other weather ready if One Call rejects the key", async () => {
    const payload = providerPayload(now);
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname === dailyPath
        ? new Response("denied", { status: 401 })
        : providerResponse(input, payload),
    );

    const state = await fetchDashboardState(weatherEnv, fetcher, undefined, now);

    expect(state.weather.status).toBe("ready");
    expect(state.weather.current).toMatchObject({
      temperatureC: 16,
      highTemperatureC: null,
      lowTemperatureC: null,
    });
    expect(state.weather.forecast).toHaveLength(8);
  });

  it("keeps other weather ready when only the daily request times out", async () => {
    const payload = providerPayload(now);
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname !== dailyPath) {
        return providerResponse(input, payload);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    });

    const state = await fetchDashboardState(weatherEnv, fetcher, 5, now);

    expect(state.weather.status).toBe("ready");
    expect(state.weather.current).toMatchObject({
      highTemperatureC: null,
      lowTemperatureC: null,
    });
    expect(state.weather.forecast).toHaveLength(8);
  });

  it("aborts an upstream request after the configured timeout", async () => {
    const fetcher = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    });

    await expect(
      fetchDashboardState(
        {
          OPENWEATHER_API_KEY: "secret",
          WEATHER_LAT: "51.5",
          WEATHER_LON: "-0.1",
          WEATHER_LOCATION_NAME: "London",
        },
        fetcher as typeof fetch,
        5,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("returns a sanitised error when the provider rejects the request", async () => {
    const cache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined),
    };
    vi.stubGlobal("caches", { default: cache });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("denied", { status: 401 })));

    const response = await onRequestGet({
      request: new Request("https://clock.example/api/state?bypass=1"),
      env: {
        OPENWEATHER_API_KEY: "do-not-expose",
        WEATHER_LAT: "51.5",
        WEATHER_LON: "-0.1",
        WEATHER_LOCATION_NAME: "London",
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "weather_unavailable" });
  });

  it("serves cached responses under a versioned key that rolls over at local midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-29T22:59:59Z"));
    const cachedResponse = Response.json({ cached: true });
    const cache = {
      match: vi.fn(async (_request: Request) => cachedResponse),
      put: vi.fn(async (_request: Request, _response: Response) => undefined),
    };
    vi.stubGlobal("caches", { default: cache });

    const context = {
      request: new Request("https://clock.example/api/state?ignored=yes"),
      env: weatherEnv,
      waitUntil: vi.fn(),
    };
    const response = await onRequestGet(context);

    expect(await response.json()).toEqual({ cached: true });
    vi.setSystemTime(new Date("2026-07-29T23:00:00Z"));
    await onRequestGet(context);

    expect(cache.match.mock.calls.map(([request]) => request.url)).toEqual([
      "https://clock.example/api/state?v=3&day=2026-07-29",
      "https://clock.example/api/state?v=3&day=2026-07-30",
    ]);
  });

  it("places a successful provider response in the canonical edge cache", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const payload = providerPayload(now);
    const cache = {
      match: vi.fn(async (_request: Request) => undefined),
      put: vi.fn(async (_request: Request, _response: Response) => undefined),
    };
    vi.stubGlobal("caches", { default: cache });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => providerResponse(input, payload)),
    );
    const backgroundTasks: Promise<unknown>[] = [];

    const response = await onRequestGet({
      request: new Request("https://clock.example/api/state?ignored=yes"),
      env: weatherEnv,
      waitUntil: (promise) => backgroundTasks.push(promise),
    });
    await Promise.all(backgroundTasks);

    expect(response.status).toBe(200);
    expect(cache.put).toHaveBeenCalledOnce();
    expect((cache.put.mock.calls[0][0] as Request).url).toBe(
      "https://clock.example/api/state?v=3&day=2026-07-30",
    );
  });
});
