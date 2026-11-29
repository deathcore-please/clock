import { DASHBOARD_STATE_VERSION, type DashboardState } from "../types/dashboard";

export const DASHBOARD_CACHE_KEY = `wall-clock:dashboard-state:v${DASHBOARD_STATE_VERSION}`;

function isNullableTemperature(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isDashboardState(value: unknown): value is DashboardState {
  if (!value || typeof value !== "object") {
    return false;
  }

  const state = value as Partial<DashboardState>;
  return (
    state.version === DASHBOARD_STATE_VERSION &&
    typeof state.generatedAt === "string" &&
    Boolean(state.weather?.current) &&
    isNullableTemperature(state.weather?.current?.highTemperatureC) &&
    isNullableTemperature(state.weather?.current?.lowTemperatureC) &&
    Array.isArray(state.weather?.forecast) &&
    state.weather.forecast.length === 8
  );
}

export function saveDashboardState(
  state: DashboardState,
  storage: Pick<Storage, "setItem"> = window.localStorage,
): void {
  if (state.weather.status !== "ready") {
    return;
  }

  try {
    storage.setItem(DASHBOARD_CACHE_KEY, JSON.stringify(state));
  } catch {
    // A wall display must continue working when storage is blocked or full.
  }
}

export function loadDashboardState(
  storage: Pick<Storage, "getItem"> = window.localStorage,
): DashboardState | null {
  try {
    const raw = storage.getItem(DASHBOARD_CACHE_KEY);
    if (!raw) {
      return null;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isDashboardState(parsed)) {
      return null;
    }

    return {
      ...parsed,
      weather: {
        ...parsed.weather,
        status: "stale",
      },
    };
  } catch {
    return null;
  }
}
