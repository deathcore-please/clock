// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { HIGH_WYCOMBE_STOP } from "../../lib/bus";
import {
  fetchBusState,
  normaliseBustimesFleet,
  onRequestGet,
} from "../../../functions/api/bus-state";

const xml = `<?xml version="1.0"?>
  <Siri><ServiceDelivery><VehicleMonitoringDelivery><VehicleActivity>
    <RecordedAtTime>2026-08-03T08:09:50+01:00</RecordedAtTime>
    <MonitoredVehicleJourney>
      <LineRef>37</LineRef><PublishedLineName>37</PublishedLineName>
      <OperatorRef>CSLB</OperatorRef><DirectionRef>outbound</DirectionRef>
      <OriginRef>${HIGH_WYCOMBE_STOP.stopId}</OriginRef>
      <DestinationRef>035000000001</DestinationRef>
      <DestinationName>Windsor Town Centre</DestinationName>
      <VehicleRef>CSLB-80456</VehicleRef>
      <VehicleLocation><Longitude>${HIGH_WYCOMBE_STOP.longitude}</Longitude><Latitude>${HIGH_WYCOMBE_STOP.latitude}</Latitude></VehicleLocation>
      <Bearing>112</Bearing>
    </MonitoredVehicleJourney>
  </VehicleActivity></VehicleMonitoringDelivery></ServiceDelivery></Siri>`;

const bustimesFleet = {
  results: [
    {
      id: 679714,
      fleet_code: "80456",
      livery: {
        id: 3384,
        name: "Carousel Country",
        left: "linear-gradient(60deg,#ee1d23 35%,#94111e 35%)",
        right: "linear-gradient(300deg,#ee1d23 35%,#94111e 35%)",
      },
    },
  ],
};

const now = new Date("2026-08-03T07:10:00Z");
const bustimesLive = {
  id: 679714,
  journey_id: 976066437,
  service_id: 76857,
  service: { line_name: "37" },
  destination: "Windsor Town Centre",
  datetime: "2026-08-03T08:09:48+01:00",
  delay: 125,
};

function fixtureFetcher({ feed = xml, fleet = bustimesFleet, live = [bustimesLive] }: {
  feed?: string;
  fleet?: unknown;
  live?: unknown;
} = {}) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname !== "bustimes.org") return new Response(feed);
    return Response.json(url.pathname === "/vehicles.json" ? live : fleet);
  });
}

function stubBustimesCache() {
  const entries = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (request: Request) => entries.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      entries.set(request.url, response.clone());
    }),
  };
  vi.stubGlobal("caches", { default: cache });
  return cache;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Cloudflare bus-state function", () => {
  it("serves deterministic scenarios without an API key in mock mode", async () => {
    const state = await fetchBusState(
      { BUS_MOCK: "true", BUS_MOCK_SCENARIO: "inbound" },
      fetch,
      100,
      new Date("2026-08-03T07:10:00Z"),
    );
    expect(state.phase).toBe("approaching_station");
    expect(state.service.line).toBe("37");
  });

  it("fetches and normalises the filtered BODS feed without exposing the key", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === "bustimes.org") {
        expect(url.searchParams.has("api_key")).toBe(false);
        if (url.pathname === "/vehicles.json") {
          expect(url.searchParams.get("service")).toBe("76857");
          return Response.json([{ ...bustimesLive, id: 679713, delay: -260 }, bustimesLive]);
        }
        expect(url.searchParams.get("operator")).toBe("CSLB");
        expect(url.searchParams.get("limit")).toBe("1000");
        return Response.json(bustimesFleet);
      }
      expect(url.searchParams.get("operatorRef")).toBe("CSLB");
      expect(url.searchParams.get("lineRef")).toBe("37");
      expect(url.searchParams.get("api_key")).toBe("top-secret");
      return new Response(xml, { status: 200 });
    });
    const state = await fetchBusState(
      { BODS_API_KEY: "top-secret" },
      fetcher as typeof fetch,
      100,
      new Date("2026-08-03T07:10:00Z"),
    );
    expect(state.phase).toBe("at_station");
    expect(state.routeVehicles[0]?.livery).toEqual({
      id: 3384,
      name: "Carousel Country",
      colours: ["#ee1d23", "#94111e"],
      angleDegrees: 60,
    });
    expect(state.punctuality).toEqual({ status: "late", deviationMinutes: 2 });
    expect(JSON.stringify(state)).not.toContain("top-secret");
    expect(JSON.stringify(state)).not.toContain("679714");
  });

  it("matches a bare BODS fleet code for both livery and timing", async () => {
    const fetcher = fixtureFetcher({ feed: xml.replace("CSLB-80456", "80456") });

    const state = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fetcher as typeof fetch,
      100,
      new Date("2026-08-03T07:10:00Z"),
    );

    expect(state.routeVehicles[0]).toMatchObject({
      id: "80456",
      livery: {
        id: 3384,
        name: "Carousel Country",
        colours: ["#ee1d23", "#94111e"],
        angleDegrees: 60,
      },
    });
    expect(state.punctuality.status).toBe("late");
  });

  it("normalises safe fleet IDs and livery data without returning raw Bustimes CSS", () => {
    const lookup = normaliseBustimesFleet({
      results: [
        {
          id: 679714,
          fleet_code: 80456,
          livery: {
            id: "not-an-id",
            name: "  Carousel\u0000  Country  ",
            left:
              "linear-gradient(-60deg,#abc,#12345678,url(javascript:alert(1)),#GGG)",
            right: "linear-gradient(420deg,#DEF,#010203,#040506,#070809,#101112)",
          },
        },
        {
          fleet_code: "no-colours",
          livery: { id: 4, name: "Unsafe", left: "url(javascript:alert(1))" },
        },
        { id: 679713, fleet_code: "80455", livery: null },
      ],
    });

    expect(lookup["80456"]).toEqual({
      vehicleId: 679714,
      livery: {
        id: null,
        name: "Carousel Country",
        colours: [
          "#aabbcc",
          "#123456",
          "#ddeeff",
          "#010203",
          "#040506",
          "#070809",
        ],
        angleDegrees: 300,
      },
    });
    expect(lookup["NO-COLOURS"]).toBeUndefined();
    expect(lookup["80455"]).toEqual({ vehicleId: 679713, livery: null });
    expect(JSON.stringify(lookup)).not.toContain("javascript");
    expect(JSON.stringify(lookup)).not.toContain("linear-gradient");
  });

  it("caches fleet IDs and liveries for 24 hours and live delays for 30 seconds", async () => {
    const cache = stubBustimesCache();
    const fetcher = fixtureFetcher();
    const first = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fetcher as typeof fetch,
      100,
      now,
    );
    const second = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fetcher as typeof fetch,
      100,
      now,
    );

    expect(first.routeVehicles[0]?.livery).toEqual(second.routeVehicles[0]?.livery);
    expect(second.punctuality).toEqual({ status: "late", deviationMinutes: 2 });
    expect(
      fetcher.mock.calls.filter(([input]) =>
        String(input).startsWith("https://bustimes.org/"),
      ),
    ).toHaveLength(2);
    expect(cache.put.mock.calls.map(([request, response]) => [
      new URL(request.url).pathname,
      response.headers.get("Cache-Control"),
    ])).toEqual(expect.arrayContaining([
      ["/api/vehicles/", "public, max-age=86400"],
      ["/vehicles.json", "public, max-age=30"],
    ]));
  });

  it.each([
    [-125, "early", -2],
    [-60, "on_time", 0],
    [0, "on_time", 0],
    [60, "on_time", 0],
    [61, "late", 1],
    [125, "late", 2],
  ])("reports a Bustimes delay of %i seconds as %s", async (delay, status, deviationMinutes) => {
    const state = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fixtureFetcher({ live: [{ ...bustimesLive, delay }] }) as typeof fetch,
      100,
      now,
    );

    expect(state.punctuality).toEqual({ status, deviationMinutes });
  });

  it("matches punctuality without a livery", async () => {
    const fetcher = fixtureFetcher({
      fleet: { results: [{ id: 679714, fleet_code: "80456", livery: null }] },
    });
    const state = await fetchBusState({ BODS_API_KEY: "secret" }, fetcher as typeof fetch, 100, now);

    expect(state.routeVehicles[0]?.livery).toBeNull();
    expect(state.punctuality).toEqual({ status: "late", deviationMinutes: 2 });
  });

  it("does not use timing for an ambiguous fleet code", async () => {
    const fetcher = fixtureFetcher({
      fleet: { results: [...bustimesFleet.results, { id: 679713, fleet_code: "80456" }] },
    });
    const state = await fetchBusState({ BODS_API_KEY: "secret" }, fetcher as typeof fetch, 100, now);

    expect(state.routeVehicles[0]?.livery?.id).toBe(3384);
    expect(state.punctuality).toEqual({ status: "unknown", deviationMinutes: null });
  });

  it.each([
    ["no live rows", []],
    ["missing delay", [{ ...bustimesLive, delay: undefined }]],
    ["null delay", [{ ...bustimesLive, delay: null }]],
    ["non-numeric delay", [{ ...bustimesLive, delay: "0" }]],
    ["another vehicle", [{ ...bustimesLive, id: 679713 }]],
    ["another service", [{ ...bustimesLive, service_id: 76858 }]],
    ["37M", [{ ...bustimesLive, service: { line_name: "37M" } }]],
    ["the opposite direction", [{ ...bustimesLive, destination: "High Wycombe" }]],
    ["a missing journey ID", [{ ...bustimesLive, journey_id: null }]],
    ["a different position timestamp", [{ ...bustimesLive, datetime: "2026-08-03T07:08:19Z" }]],
    ["an invalid timestamp", [{ ...bustimesLive, datetime: "now" }]],
    ["ambiguous journeys", [bustimesLive, { ...bustimesLive, journey_id: 976066438 }]],
  ])("keeps the map without reporting punctuality for %s", async (_name, live) => {
    const state = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fixtureFetcher({ live }) as typeof fetch,
      100,
      now,
    );

    expect(state.status).toBe("ready");
    expect(state.position).not.toBeNull();
    expect(state.punctuality).toEqual({ status: "unknown", deviationMinutes: null });
  });

  it("rejects a Bustimes position three minutes old even when it is close to the BODS timestamp", async () => {
    const state = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fixtureFetcher({
        feed: xml.replace("08:09:50", "08:07:10"),
        live: [{ ...bustimesLive, datetime: "2026-08-03T07:07:00Z" }],
      }) as typeof fetch,
      100,
      now,
    );

    expect(state.status).toBe("ready");
    expect(state.punctuality).toEqual({ status: "unknown", deviationMinutes: null });
  });

  it.each([
    ["stale", xml.replace("08:09:50", "08:07:00")],
    ["not_tracking", xml.replace(String(HIGH_WYCOMBE_STOP.latitude), "51.1")],
  ])("skips live timing when the main bus is %s", async (status, feed) => {
    const fetcher = fixtureFetcher({ feed });
    const state = await fetchBusState({ BODS_API_KEY: "secret" }, fetcher as typeof fetch, 100, now);

    expect(state.status).toBe(status);
    expect(state.routeVehicles).toHaveLength(1);
    expect(state.punctuality).toEqual({ status: "unknown", deviationMinutes: null });
    expect(fetcher.mock.calls.some(([input]) => String(input).includes("/vehicles.json"))).toBe(false);
  });

  it.each([
    [503, {}, 60],
    [429, { "Retry-After": "120" }, 120],
  ] as const)("backs off on a %i timing response without affecting positions", async (status, headers, ttl) => {
    const cache = stubBustimesCache();
    const fixture = fixtureFetcher();
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("/vehicles.json")
        ? new Response(null, { status, headers })
        : fixture(input),
    );

    for (let index = 0; index < 2; index++) {
      const state = await fetchBusState({ BODS_API_KEY: "secret" }, fetcher as typeof fetch, 100, now);
      expect(state.status).toBe("ready");
      expect(state.routeVehicles[0]?.livery?.id).toBe(3384);
      expect(state.punctuality).toEqual({ status: "unknown", deviationMinutes: null });
    }
    expect(fetcher.mock.calls.filter(([input]) => String(input).includes("/vehicles.json"))).toHaveLength(1);
    const failure = cache.put.mock.calls.find(([request]) => request.url.includes("/vehicles.json"));
    expect(failure?.[1].headers.get("Cache-Control")).toBe(`public, max-age=${ttl}`);
  });

  it("keeps live bus positions available when Bustimes rejects enrichment", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      return url.hostname === "bustimes.org"
        ? new Response("unavailable", { status: 503 })
        : new Response(xml);
    });
    const state = await fetchBusState(
      { BODS_API_KEY: "secret" },
      fetcher as typeof fetch,
      100,
      new Date("2026-08-03T07:10:00Z"),
    );

    expect(state.status).toBe("ready");
    expect(state.routeVehicles[0]?.livery).toBeNull();
  });

  it("keeps live positions available when Bustimes exceeds its timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.hostname !== "bustimes.org") {
            return Promise.resolve(new Response(xml));
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        },
      );
      const pending = fetchBusState(
        { BODS_API_KEY: "secret" },
        fetcher as typeof fetch,
        8_000,
        new Date("2026-08-03T07:10:00Z"),
      );

      await vi.advanceTimersByTimeAsync(3_000);
      const state = await pending;

      expect(state.status).toBe("ready");
      expect(state.routeVehicles[0]?.livery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts BODS after the configured timeout", async () => {
    const fetcher = vi.fn((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      }),
    );
    await expect(
      fetchBusState({ BODS_API_KEY: "secret" }, fetcher as typeof fetch, 5),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("returns a sanitised error for rejected or malformed provider data", async () => {
    const cache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined),
    };
    vi.stubGlobal("caches", { default: cache });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("denied", { status: 401 })));
    const response = await onRequestGet({
      request: new Request("https://clock.example/api/bus-state"),
      env: { BODS_API_KEY: "never-return-this" },
      waitUntil: vi.fn(),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "bus_unavailable" });
  });

  it("uses a canonical ten-second edge cache", async () => {
    const cachedResponse = Response.json({ cached: true });
    const cache = {
      match: vi.fn(async (_request: Request) => cachedResponse),
      put: vi.fn(async (_request: Request, _response: Response) => undefined),
    };
    vi.stubGlobal("caches", { default: cache });
    const response = await onRequestGet({
      request: new Request("https://clock.example/api/bus-state?ignored=yes"),
      env: { BODS_API_KEY: "secret" },
      waitUntil: vi.fn(),
    });
    expect(await response.json()).toEqual({ cached: true });
    expect((cache.match.mock.calls[0][0] as Request).url).toBe(
      "https://clock.example/api/bus-state",
    );
  });

  it("caches a successful live response", async () => {
    const cache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined),
    };
    vi.stubGlobal("caches", { default: cache });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(xml)));
    const backgroundTasks: Promise<unknown>[] = [];
    const response = await onRequestGet({
      request: new Request("https://clock.example/api/bus-state"),
      env: { BODS_API_KEY: "secret" },
      waitUntil: (promise) => backgroundTasks.push(promise),
    });
    await Promise.all(backgroundTasks);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("max-age=10");
    expect(cache.put).toHaveBeenCalledOnce();
  });
});
