import { test as base, expect, type Page } from "@playwright/test";

/** The bridge is mocked at the HTTP boundary with real envelope shapes. Any
 *  unexpected call fails the test instead of silently inventing data. */
export const test = base.extend<{ consoleErrors: string[] }>({
  consoleErrors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") {
        const loc = m.location();
        // Mocked 4xx/5xx responses produce a Chromium resource error; only
        // those deliberate failures are allowed.
        if (!/^Failed to load resource:/.test(m.text())) errors.push(`console.error: ${m.text()} @ ${loc.url}`);
      }
    });
    await use(errors);
    expect(errors, `browser errors:\n${errors.join("\n") || "(none)"}`).toEqual([]);
  },
});

export { expect };

export interface BridgeState {
  bots: Record<string, unknown>[];
  projects: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  routines: Record<string, unknown>[];
  requests: Array<{ method: string; path: string; body: unknown }>;
}

export async function mockBridge(page: Page): Promise<BridgeState> {
  const state: BridgeState = {
    bots: [{ id: "bot-1", name: "Weekly review", provider: "anthropic", state: "idle", last_activity: "2026-11-28T09:00:00Z" }],
    projects: [{ id: "p1", name: "keel", path: "C:\\work\\keel", trusted: true }],
    tasks: [{ id: "t1", title: "Review changes", project_id: "p1" }],
    routines: [],
    requests: [],
  };
  let sseCount = 0;
  await page.route("**/api/bridge/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/bridge\//, "");
    let body: unknown = null;
    try { body = request.postData() ? JSON.parse(request.postData() ?? "null") : null; } catch { /* unchanged */ }
    state.requests.push({ method: request.method(), path, body });
    const json = (status: number, value: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });

    if (path === "events") {
      sseCount += 1;
      if (sseCount > 1) return; // keep the real bridge-like stream open
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: ": ping\n\n" });
    }
    if (path === "providers" && request.method() === "GET") return json(200, { providers: [{ id: "anthropic", name: "Anthropic", configured: true }] });
    if (path === "bots" && request.method() === "GET") return json(200, { bots: state.bots });
    if (path === "bots" && request.method() === "POST") {
      const created = { id: "bot-2", name: "Untitled task", engine: "provider" };
      state.bots = [created, ...state.bots];
      return json(201, { bot: created });
    }
    if (/^bots\/[^/]+\/rows$/.test(path)) return json(200, { rows: [] });
    if (/^bots\/[^/]+\/(approvals|asks|cancel|update|fork|rewind|restore)/.test(path)) return json(200, { ok: true, bot: state.bots[0] });
    if (path === "projects" && request.method() === "GET") return json(200, { projects: state.projects });
    if (path === "projects" && request.method() === "POST") return json(201, { project: { id: "p2", ...((body ?? {}) as object) } });
    if (/^projects\/[^/]+\/(open|chat|model|trust|remove)$/.test(path)) return json(200, { project: state.projects[0] });
    if (/^projects\/[^/]+\/tree$/.test(path)) return json(200, { tree: [] });
    if (path === "library" && request.method() === "GET") return json(200, { files: [] });
    if (path === "tasks" && request.method() === "GET") return json(200, { tasks: state.tasks });
    if (path === "routines" && request.method() === "GET") return json(200, { routines: state.routines });
    if (path === "routines" && request.method() === "POST") {
      const created = { id: "r1", ...((body ?? {}) as object), enabled: true };
      state.routines = [created];
      return json(201, { routine: created });
    }
    if (/^routines\/[^/]+\/(run|enable|disable)$/.test(path)) return json(200, { ok: true });
    if (path === "skills" && request.method() === "GET") return json(200, { skills: [] });
    if (path === "connectors" && request.method() === "GET") return json(200, { connectors: [] });
    if (path === "providers/catalog") return json(200, { models: ["claude-sonnet-4-5"] });
    if (path === "usage") return json(200, { usage: {} });
    if (path === "keep-awake") return request.method() === "GET" ? json(200, false) : json(200, true);
    if (path === "shells") return json(200, { shells: [] });
    return json(404, { error: "unmocked_bridge_route", path });
  });
  return state;
}

export async function openApp(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("keel-onboarding-done", "true");
      localStorage.removeItem("keel-surface");
      localStorage.removeItem("keel-cowork-bot");
      localStorage.removeItem("keel-desktop-zoom");
      localStorage.removeItem("keel-desktop-nav");
      localStorage.removeItem("keel-desktop-pinned");
    } catch { /* storage disabled */ }
  });
  await page.goto("/");
  await expect(page.locator(".keel-app")).toBeVisible();
}
