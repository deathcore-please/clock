import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./components/BusMap", () => ({
  BusMap: () => <div data-testid="bus-map" />,
}));
import App, { selectVisibleForecast } from "./App";
import { DASHBOARD_CACHE_KEY } from "./lib/dashboard-cache";
import { createMockBusState } from "./mocks/bus";
import { createMockDashboardState } from "./mocks/dashboard";
import { createMockTaskState } from "./mocks/tasks";
import {
  neutralAmbientLight,
  type AmbientLightState,
  type DashboardState,
} from "./types/dashboard";
import type { TaskState } from "./types/tasks";

function dashboardFetch(
  ambient: AmbientLightState = neutralAmbientLight,
  tasks: TaskState = createMockTaskState(new Date()),
  dashboard?: DashboardState,
) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/api/ambient-state")) {
      return Response.json(ambient, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.includes("/api/bus-state")) {
      const scenario = new URL(url, "http://localhost").searchParams.get("scenario");
      return Response.json(
        createMockBusState(
          scenario === "outbound" ||
            scenario === "inbound" ||
            scenario === "stale" ||
            scenario === "untracked"
            ? scenario
            : "station",
          new Date(),
        ),
      );
    }
    if (url.includes("/api/tasks-state")) {
      return Response.json(tasks, { headers: { "Cache-Control": "no-store" } });
    }
    return Response.json(dashboard ?? createMockDashboardState(new Date()));
  });
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.stubGlobal("fetch", dashboardFetch());
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => null,
  });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: vi.fn(async () => undefined),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
});

describe("wall clock dashboard", () => {
  it("renders current weather, six forecast periods, and live tasks", async () => {
    render(<App />);

    expect(await screen.findByRole("img", { name: "few clouds" })).toBeInTheDocument();
    expect(screen.queryByText("few clouds")).not.toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(6);
    expect(screen.queryByText(/% rain/)).not.toBeInTheDocument();
    expect(screen.queryByText("Next 24 hours")).not.toBeInTheDocument();
    expect(screen.getByText("Cancel passport issue application")).toBeInTheDocument();
    expect(screen.getByText("4 OPEN")).toBeInTheDocument();
    expect(screen.getAllByText("0 DAYS")).toHaveLength(4);
    expect(screen.getByText("New Delhi")).toBeInTheDocument();
    expect(screen.getByText(/GST$/)).toBeInTheDocument();
    expect(screen.queryByText("London")).not.toBeInTheDocument();
    expect(screen.getByText("High / Low")).toBeInTheDocument();
    expect(screen.getByText("19° / 13°")).toBeInTheDocument();
    expect(screen.queryByText("Wind")).not.toBeInTheDocument();
  });

  it("advances the visible forecast window as periods pass", () => {
    const state = createMockDashboardState(new Date("2026-07-29T09:00:00Z"));
    const firstWindow = selectVisibleForecast(
      state.weather.forecast,
      new Date("2026-07-29T09:00:00Z"),
    );
    const laterWindow = selectVisibleForecast(
      state.weather.forecast,
      new Date("2026-07-29T16:00:00Z"),
    );

    expect(firstWindow).toHaveLength(6);
    expect(laterWindow).toHaveLength(6);
    expect(laterWindow[0].at).not.toBe(firstWindow[0].at);
  });

  it("requests fullscreen on the outer frame with navigation hidden", async () => {
    const { container } = render(<App />);
    const button = screen.getByRole("button", { name: "Enter fullscreen" });
    fireEvent.click(button);
    await waitFor(() =>
      expect(HTMLElement.prototype.requestFullscreen).toHaveBeenCalledOnce(),
    );
    expect(HTMLElement.prototype.requestFullscreen).toHaveBeenCalledWith({
      navigationUI: "hide",
    });
    expect(
      vi.mocked(HTMLElement.prototype.requestFullscreen).mock.contexts[0],
    ).toBe(container.querySelector(".viewport-shell"));
  });

  it("paints three non-interactive, accessibility-hidden bezels around the canvas", async () => {
    const { container } = render(<App />);
    await screen.findByRole("img", { name: "few clouds" });
    const stage = container.querySelector(".display-stage");
    expect(stage).toHaveStyle({ width: "1080px", height: "1920px" });
    expect(stage?.querySelector(".display-viewport .dashboard")).toBeInTheDocument();
    const frame = stage?.querySelector(".display-frame");
    expect(frame).toHaveAttribute("aria-hidden", "true");
    expect(frame?.querySelectorAll(".display-bezel")).toHaveLength(3);
    for (const side of ["top", "right", "bottom"]) {
      expect(frame?.querySelector(`.display-bezel--${side}`)).toBeInTheDocument();
    }
  });

  it("keeps the dashboard and fullscreen control usable after a refused request", async () => {
    vi.mocked(HTMLElement.prototype.requestFullscreen).mockRejectedValueOnce(
      new Error("Fullscreen denied"),
    );
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));
    await waitFor(() =>
      expect(HTMLElement.prototype.requestFullscreen).toHaveBeenCalledOnce(),
    );
    expect(await screen.findByRole("img", { name: "few clouds" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));
    expect(HTMLElement.prototype.requestFullscreen).toHaveBeenCalledTimes(2);
  });

  it("hides the cursor in fullscreen and restores the control and cursor on exit", async () => {
    vi.useFakeTimers();
    let fullscreenElement: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullscreenElement,
    });

    const { container } = render(<App />);
    await act(async () => {
      fullscreenElement = container.querySelector(".viewport-shell");
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(screen.queryByRole("button", { name: "Enter fullscreen" })).not.toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(3_001);
    });
    expect(container.querySelector(".viewport-shell")).toHaveClass("cursor-hidden");

    fireEvent.pointerMove(document);
    expect(container.querySelector(".viewport-shell")).not.toHaveClass("cursor-hidden");
    await act(async () => {
      vi.advanceTimersByTime(3_001);
    });
    expect(container.querySelector(".viewport-shell")).toHaveClass("cursor-hidden");

    await act(async () => {
      fullscreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(screen.getByRole("button", { name: "Enter fullscreen" })).toBeInTheDocument();
    expect(container.querySelector(".viewport-shell")).not.toHaveClass("cursor-hidden");
    await act(async () => {
      vi.advanceTimersByTime(3_001);
    });
    expect(container.querySelector(".viewport-shell")).not.toHaveClass("cursor-hidden");
    vi.useRealTimers();
  });

  it("removes fullscreen and pointer listeners when the dashboard unmounts", async () => {
    const removed = vi.spyOn(document, "removeEventListener");
    const { unmount } = render(<App />);
    await screen.findByRole("img", { name: "few clouds" });
    unmount();

    expect(removed).toHaveBeenCalledWith("fullscreenchange", expect.any(Function));
    expect(removed).toHaveBeenCalledWith("pointermove", expect.any(Function));
  });

  it("uses saved weather when the network is unavailable", async () => {
    localStorage.setItem(
      DASHBOARD_CACHE_KEY,
      JSON.stringify(createMockDashboardState(new Date("2026-07-29T12:00:00Z"))),
    );
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));

    render(<App />);

    expect(await screen.findByText(/Offline.*showing saved weather/)).toBeInTheDocument();
  });

  it("shows dashes for unavailable daily highs and lows without hiding other weather", async () => {
    const dashboard = createMockDashboardState();
    const current = dashboard.weather.current;
    dashboard.weather.current =
      current && { ...current, highTemperatureC: null, lowTemperatureC: null };
    vi.stubGlobal("fetch", dashboardFetch(undefined, undefined, dashboard));
    render(<App />);

    expect(await screen.findByText("\u2014 / \u2014")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "few clouds" })).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(6);
  });

  it("hides yesterday's saved daily range as the clock passes London midnight", async () => {
    vi.useFakeTimers();
    const beforeMidnight = new Date("2026-07-29T22:59:59Z");
    vi.setSystemTime(beforeMidnight);
    localStorage.setItem(
      DASHBOARD_CACHE_KEY,
      JSON.stringify(createMockDashboardState(beforeMidnight)),
    );
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    render(<App />);
    expect(screen.getByText("19° / 13°")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });

    expect(screen.queryByText("19° / 13°")).not.toBeInTheDocument();
    expect(screen.getByText("\u2014 / \u2014")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "few clouds" })).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(6);
  });

  it("keeps the clock visible when no weather has ever loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));

    render(<App />);

    expect(await screen.findByText("Weather unavailable")).toBeInTheDocument();
    expect(screen.getByLabelText(/\d{2}:\d{2}:\d{2}/)).toBeInTheDocument();
    expect(document.querySelector(".viewport-shell")).toHaveStyle({
      "--display-background": "rgb(0, 0, 0)",
      "--display-ink": "rgb(247, 247, 244)",
    });
  });

  it("applies a live bulb colour to the normal dashboard", async () => {
    vi.stubGlobal(
      "fetch",
      dashboardFetch({
        available: true,
        on: true,
        mode: "colour",
        rgb: [255, 220, 0],
        brightness: 3,
        updatedAt: new Date().toISOString(),
      }),
    );
    const { container } = render(<App />);
    const shell = container.querySelector(".viewport-shell");
    await waitFor(() => expect(shell).toHaveAttribute("data-ambient-theme", "colour"));
    expect(shell).toHaveStyle({
      "--display-background": "rgb(255, 220, 0)",
      "--display-ink": "rgb(0, 0, 0)",
      "--card-background": "rgb(0, 0, 0)",
      "--card-ink": "rgb(255, 220, 0)",
    });
  });

  it("shows an empty live list without stretching task rows", async () => {
    vi.stubGlobal(
      "fetch",
      dashboardFetch(neutralAmbientLight, {
        status: "ready",
        updatedAt: new Date().toISOString(),
        items: [],
      }),
    );
    const { container } = render(<App />);

    expect(await screen.findByText("No pending tasks")).toBeInTheDocument();
    expect(screen.getByText("0 OPEN")).toBeInTheDocument();
    expect(container.querySelector(".tasks-section")).toHaveAttribute(
      "data-density",
      "compact",
    );
  });

  it("uses dense rows and renders only the first twelve tasks on a larger list", async () => {
    const timestamp = new Date().toISOString();
    const tasks: TaskState = {
      status: "stale",
      updatedAt: timestamp,
      items: Array.from({ length: 13 }, (_, index) => ({
        uid: `task-${index + 1}`,
        summary: `Task ${index + 1}`,
        firstSeenAt: timestamp,
      })),
    };
    vi.stubGlobal("fetch", dashboardFetch(neutralAmbientLight, tasks));
    const { container } = render(<App />);

    expect(await screen.findByText("13 OPEN \u00b7 SAVED")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
    expect(screen.getByText("Task 1")).toBeInTheDocument();
    expect(screen.queryByText("Task 13")).not.toBeInTheDocument();
    expect(container.querySelector(".tasks-section")).toHaveAttribute(
      "data-density",
      "dense",
    );
  });

  it("keeps black text and inverse cards for a dark live bulb colour", async () => {
    vi.stubGlobal(
      "fetch",
      dashboardFetch({
        available: true,
        on: true,
        mode: "colour",
        rgb: [30, 0, 70],
        brightness: 255,
        updatedAt: new Date().toISOString(),
      }),
    );
    const { container } = render(<App />);
    const shell = container.querySelector(".viewport-shell");
    await waitFor(() => expect(shell).toHaveAttribute("data-ambient-theme", "colour"));
    expect(shell).toHaveStyle({
      "--display-background": "rgb(30, 0, 70)",
      "--display-ink": "rgb(0, 0, 0)",
      "--card-background": "rgb(0, 0, 0)",
      "--card-ink": "rgb(30, 0, 70)",
    });
  });

  it.each<AmbientLightState>([
    {
      available: true,
      on: true,
      mode: "white",
      rgb: [255, 255, 255],
      brightness: 255,
      updatedAt: new Date().toISOString(),
    },
    {
      available: true,
      on: true,
      mode: "colour",
      rgb: [255, 0, 0],
      brightness: 255,
      updatedAt: new Date().toISOString(),
    },
    { ...neutralAmbientLight },
  ])("forces commute mode to the original monochrome palette", async (ambient) => {
    window.history.replaceState({}, "", "/?previewBus=station");
    const fetcher = dashboardFetch(ambient);
    vi.stubGlobal("fetch", fetcher);
    const { container } = render(<App />);
    expect(await screen.findByLabelText("Route 37 commute dashboard")).toBeInTheDocument();
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        "/api/ambient-state",
        expect.objectContaining({ cache: "no-store" }),
      ),
    );
    expect(container.querySelector(".viewport-shell")).toHaveStyle({
      "--display-background": "rgb(0, 0, 0)",
      "--display-ink": "rgb(247, 247, 244)",
      "--card-background": "rgba(247, 247, 244, 0.035)",
      "--card-ink": "rgb(247, 247, 244)",
    });
  });

  it.each([
    ["station", "At High Wycombe Bus Station"],
    ["outbound", "Towards Trinity Church"],
    ["inbound", "Approaching High Wycombe"],
    ["stale", "Towards Trinity Church"],
    ["untracked", "Route 37 is not currently tracking"],
  ])("renders the %s commute preview", async (scenario, heading) => {
    window.history.replaceState({}, "", `/?previewBus=${scenario}`);
    render(<App />);

    expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Current temperature" })).toHaveTextContent("17°");
    expect(screen.getByLabelText("Route 37")).toHaveTextContent("37");
    expect(screen.getByTestId("bus-map")).toBeInTheDocument();
    expect(screen.queryByText("Tasks")).not.toBeInTheDocument();
    expect(screen.queryByText(/Approx\./)).not.toBeInTheDocument();
    expect(screen.queryByText(/normal dashboard returns/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^(Carousel Buses|Towards (Windsor Town Centre|High Wycombe|Bourne End))$/)).not.toBeInTheDocument();
    const details = screen.getByRole("region", { name: "Bus tracking details" });
    expect(details).toHaveTextContent("Location");
    expect(details).toHaveTextContent("Running");
    expect(details).not.toHaveTextContent("Target");
    if (scenario === "stale") {
      expect(screen.getByText("Tracking stale")).toBeInTheDocument();
    }
  });

  it.each([
    { temperatureC: 0, expected: "0°", label: "Current temperature" },
    { temperatureC: null, expected: "\u2014", label: "Current temperature unavailable" },
  ])("renders $expected for a commute temperature of $temperatureC", async ({
    temperatureC,
    expected,
    label,
  }) => {
    const dashboard = createMockDashboardState();
    const current = dashboard.weather.current;
    dashboard.weather.current =
      current && temperatureC !== null ? { ...current, temperatureC } : null;
    dashboard.weather.status = temperatureC === null ? "unavailable" : "ready";
    vi.stubGlobal("fetch", dashboardFetch(undefined, undefined, dashboard));
    window.history.replaceState({}, "", "/?previewBus=outbound");
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Towards Trinity Church" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: label })).toHaveTextContent(expected);
  });

  it("enters at 08:08 and returns to the normal dashboard at 08:30", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T07:07:59Z"));
    render(<App />);
    expect(screen.getByText("Tasks")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(screen.getByLabelText("Route 37 commute dashboard")).toBeInTheDocument();

    await act(async () => {
      vi.setSystemTime(new Date("2026-08-03T07:30:00Z"));
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.queryByTestId("bus-map")).not.toBeInTheDocument();
  });

  it("toggles between the normal and commute dashboards with the M key", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T11:00:00Z"));
    render(<App />);

    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.queryByTestId("bus-map")).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "m" });
    expect(screen.getByLabelText("Route 37 commute dashboard")).toBeInTheDocument();
    expect(screen.getByTestId("bus-map")).toBeInTheDocument();
    expect(screen.queryByText("Tasks")).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "M" });
    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.queryByTestId("bus-map")).not.toBeInTheDocument();
  });

  it("ignores modified, repeated, and typing-field M key presses", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T11:00:00Z"));
    render(<App />);

    fireEvent.keyDown(window, { key: "m", ctrlKey: true });
    fireEvent.keyDown(window, { key: "m", altKey: true });
    fireEvent.keyDown(window, { key: "m", metaKey: true });
    fireEvent.keyDown(window, { key: "m", repeat: true });

    const input = document.createElement("input");
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: "m" });
    input.remove();

    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.queryByTestId("bus-map")).not.toBeInTheDocument();
  });
});
