import { localDateKey } from "./formatters";
import {
  DASHBOARD_STATE_VERSION,
  neutralAmbientLight,
  type DashboardState,
  type ForecastPeriod,
} from "../types/dashboard";

interface OpenWeatherCondition {
  id?: unknown;
  description?: unknown;
}

interface OpenWeatherCurrent {
  dt?: unknown;
  main?: {
    temp?: unknown;
    feels_like?: unknown;
    humidity?: unknown;
  };
  wind?: {
    speed?: unknown;
  };
  weather?: OpenWeatherCondition[];
}

interface OpenWeatherForecastItem {
  dt?: unknown;
  main?: {
    temp?: unknown;
  };
  pop?: unknown;
  weather?: OpenWeatherCondition[];
}

interface OpenWeatherForecast {
  list?: OpenWeatherForecastItem[];
}

interface OpenWeatherDailyTimeline {
  data?: Array<{
    dt?: unknown;
    temp?: { max?: unknown; min?: unknown };
  }>;
}

export interface WeatherConfiguration {
  locationName: string;
  timezone: string;
}

function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid weather field: ${field}`);
  }
  return value;
}

function conditionFrom(value: OpenWeatherCondition[] | undefined): {
  conditionId: number;
  description: string;
} {
  const condition = value?.[0];
  if (!condition || typeof condition.description !== "string") {
    throw new Error("Invalid weather condition");
  }

  return {
    conditionId: requiredNumber(condition.id, "weather.id"),
    description: condition.description,
  };
}

export function metresPerSecondToKmh(value: number): number {
  return Math.round(value * 3.6 * 10) / 10;
}

function dailyHighLow(payload: unknown, now: Date, timezone: string) {
  const data = (payload as OpenWeatherDailyTimeline | null)?.data;
  const today = localDateKey(now, timezone);
  const daily = Array.isArray(data)
    ? data.find((entry) => {
        if (typeof entry?.dt !== "number") return false;
        const date = new Date(entry.dt * 1000);
        return Number.isFinite(date.getTime()) && localDateKey(date, timezone) === today;
      })
    : undefined;
  const highTemperatureC = daily?.temp?.max;
  const lowTemperatureC = daily?.temp?.min;
  if (
    typeof highTemperatureC !== "number" ||
    !Number.isFinite(highTemperatureC) ||
    typeof lowTemperatureC !== "number" ||
    !Number.isFinite(lowTemperatureC) ||
    highTemperatureC < lowTemperatureC
  ) {
    return { highTemperatureC: null, lowTemperatureC: null };
  }
  return { highTemperatureC, lowTemperatureC };
}

export function normaliseOpenWeather(
  currentPayload: unknown,
  forecastPayload: unknown,
  dailyPayload: unknown,
  configuration: WeatherConfiguration,
  now = new Date(),
): DashboardState {
  const current = currentPayload as OpenWeatherCurrent;
  const forecast = forecastPayload as OpenWeatherForecast;

  const currentCondition = conditionFrom(current.weather);
  const currentTimestamp = requiredNumber(current.dt, "current.dt");
  const currentTemperatureC = requiredNumber(current.main?.temp, "current.main.temp");

  if (!Array.isArray(forecast.list)) {
    throw new Error("Invalid forecast list");
  }

  const nowSeconds = now.getTime() / 1000;
  const futurePeriods = forecast.list
    .map((period) => ({
      source: period,
      timestamp: requiredNumber(period.dt, "forecast.dt"),
      temperatureC: requiredNumber(period.main?.temp, "forecast.main.temp"),
    }))
    .filter(({ timestamp }) => timestamp > nowSeconds)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (futurePeriods.length < 8) {
    throw new Error("Forecast did not contain eight future periods");
  }

  const periods: ForecastPeriod[] = futurePeriods
    .slice(0, 8)
    .map(({ source, timestamp, temperatureC }) => {
      const condition = conditionFrom(source.weather);
      const probability = requiredNumber(source.pop ?? 0, "forecast.pop");

      return {
        at: new Date(timestamp * 1000).toISOString(),
        temperatureC,
        precipitationProbability: Math.round(Math.min(1, Math.max(0, probability)) * 100),
        ...condition,
      };
    });

  return {
    version: DASHBOARD_STATE_VERSION,
    generatedAt: now.toISOString(),
    weather: {
      status: "ready",
      fetchedAt: now.toISOString(),
      location: {
        name: configuration.locationName,
        timezone: configuration.timezone,
      },
      current: {
        observedAt: new Date(currentTimestamp * 1000).toISOString(),
        temperatureC: currentTemperatureC,
        feelsLikeC: requiredNumber(current.main?.feels_like, "current.main.feels_like"),
        humidityPercent: requiredNumber(current.main?.humidity, "current.main.humidity"),
        ...dailyHighLow(dailyPayload, now, configuration.timezone),
        windKmh: metresPerSecondToKmh(
          requiredNumber(current.wind?.speed, "current.wind.speed"),
        ),
        ...currentCondition,
      },
      forecast: periods,
    },
    ambient: {
      light: { ...neutralAmbientLight },
    },
  };
}
