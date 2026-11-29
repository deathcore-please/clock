import { describe, expect, it } from "vitest";
import { metresPerSecondToKmh, normaliseOpenWeather } from "./weather";

function makePayload(now: Date) {
  const start = Math.floor(now.getTime() / 1000);
  return {
    current: {
      dt: start,
      main: {
        temp: 17.4,
        feels_like: 16.8,
        humidity: 71,
        temp_max: 100,
        temp_min: -100,
      },
      wind: { speed: 4.1 },
      weather: [{ id: 801, description: "few clouds" }],
    },
    forecast: {
      list: Array.from({ length: 10 }, (_, index) => ({
        dt: start + (index - 1) * 10_800,
        main: { temp: 12 + index },
        pop: index / 10,
        weather: [{ id: index % 2 === 0 ? 800 : 500, description: "forecast" }],
      })),
    },
  };
}

describe("weather normalisation", () => {
  it("converts wind speed to kilometres per hour", () => {
    expect(metresPerSecondToKmh(4.1)).toBe(14.8);
  });

  it("returns the next eight chronological periods", () => {
    const now = new Date("2026-07-29T12:00:00.000Z");
    const payload = makePayload(now);
    const state = normaliseOpenWeather(
      payload.current,
      payload.forecast,
      null,
      { locationName: "London", timezone: "Europe/London" },
      now,
    );

    expect(state.weather.forecast).toHaveLength(8);
    expect(state.weather.forecast[0].at).toBe("2026-07-29T15:00:00.000Z");
    expect(state.weather.forecast[7].at).toBe("2026-07-30T12:00:00.000Z");
    expect(state.weather.current?.windKmh).toBe(14.8);
  });

  it.each([
    ["2026-12-05T23:30:00Z", "2026-12-05T12:00:00Z"],
    ["2026-07-29T23:05:00Z", "2026-07-30T11:00:00Z"],
    ["2026-10-24T23:30:00Z", "2026-10-25T12:00:00Z"],
  ])("uses the provider's full-day range for the local date at %s", (nowAt, dailyAt) => {
    const now = new Date(nowAt);
    const payload = makePayload(now);
    const dt = Date.parse(dailyAt) / 1000;
    const daily = {
      data: [
        { dt: dt - 86_400, temp: { max: 31, min: 22 } },
        { dt: dt + 86_400, temp: { max: 35, min: 21 } },
        { dt, temp: { max: 24.7, min: 0 } },
      ],
    };
    const state = normaliseOpenWeather(
      payload.current,
      payload.forecast,
      daily,
      { locationName: "High Wycombe", timezone: "Europe/London" },
      now,
    );

    expect(state.weather.current).toMatchObject({
      highTemperatureC: 24.7,
      lowTemperatureC: 0,
      temperatureC: 17.4,
    });
  });

  const today = Date.parse("2026-12-05T12:00:00Z") / 1000;
  it.each([
    ["a missing daily response", null],
    ["only tomorrow's daily record", { data: [{ dt: today + 86_400, temp: { max: 18, min: 11 } }] }],
    ["a missing daily minimum", { data: [{ dt: today, temp: { max: 18 } }] }],
    ["a malformed daily value", { data: [{ dt: today, temp: { max: "18", min: 11 } }] }],
  ])("keeps other weather ready with %s", (_case, daily) => {
    const now = new Date("2026-12-05T23:30:00Z");
    const payload = makePayload(now);
    const state = normaliseOpenWeather(
      payload.current,
      payload.forecast,
      daily,
      { locationName: "High Wycombe", timezone: "Europe/London" },
      now,
    );

    expect(state.weather.status).toBe("ready");
    expect(state.weather.current).toMatchObject({
      highTemperatureC: null,
      lowTemperatureC: null,
      temperatureC: 17.4,
    });
    expect(state.weather.forecast).toHaveLength(8);
  });

  it("rejects malformed provider data", () => {
    expect(() =>
      normaliseOpenWeather(
        {},
        {},
        null,
        { locationName: "London", timezone: "Europe/London" },
        new Date(),
      ),
    ).toThrow("Invalid weather condition");
  });
});
