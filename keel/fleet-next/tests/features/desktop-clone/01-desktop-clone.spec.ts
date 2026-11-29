import { test, expect, mockBridge, openApp } from "./fixtures";

test("Chat/Code switch swaps nav and main view without changing the four-surface tab bar", async ({ page, consoleErrors }) => {
  void consoleErrors;
  await mockBridge(page);
  await openApp(page);

  const surfaceTabs = page.getByRole("tablist", { name: "Work surface" });
  expect((await surfaceTabs.getByRole("tab").allTextContents()).map((t) => t.trim())).toEqual([
    "Cowork", "Code", "Duet", "Fleet",
  ]);
  await expect(surfaceTabs.getByRole("tab", { name: "Cowork" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("navigation", { name: "Chat navigation" }).getByRole("button", { name: "Projects" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "You're here!" })).toBeVisible();

  await page.getByRole("button", { name: "Code mode" }).click();
  await expect(page.locator(".keel-statusbar")).toContainText("Surface: code");
  await expect(surfaceTabs.getByRole("tab", { name: "Code" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("navigation", { name: "Chat navigation" })).toHaveCount(0);
  const codeNav = page.getByRole("navigation", { name: "Code navigation" });
  await expect(codeNav.getByRole("button", { name: "New" })).toBeVisible();
  await expect(codeNav.getByRole("button", { name: "Customize" })).toBeVisible();
  await expect(codeNav.getByRole("button", { name: "More" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();

  await page.getByRole("button", { name: "Chat mode" }).click();
  await expect(page.locator(".keel-statusbar")).toContainText("Surface: cowork");
  await expect(page.getByRole("navigation", { name: "Chat navigation" }).getByRole("button", { name: "Scheduled" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "You're here!" })).toBeVisible();
  expect((await surfaceTabs.getByRole("tab").allTextContents()).map((t) => t.trim())).toEqual([
    "Cowork", "Code", "Duet", "Fleet",
  ]);
});

test("sidebar items open real pages and back/forward navigate between them", async ({ page, consoleErrors }) => {
  void consoleErrors;
  await mockBridge(page);
  await openApp(page);
  const chatNav = page.getByRole("navigation", { name: "Chat navigation" });

  await chatNav.getByRole("button", { name: "Projects" }).click();
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await chatNav.getByRole("button", { name: "Scheduled" }).click();
  await expect(page.getByRole("heading", { name: "Scheduled tasks", exact: true })).toBeVisible();
  await chatNav.getByRole("button", { name: "Customize" }).click();
  await expect(page.getByRole("tablist", { name: "Customize categories" })).toBeVisible();
  await page.getByRole("tab", { name: "Connectors" }).click();
  await expect(page.getByRole("tab", { name: "Connectors" })).toHaveAttribute("aria-selected", "true");
  await chatNav.getByRole("button", { name: "Artifacts" }).click();
  await expect(page.getByRole("heading", { name: "Artifacts" })).toBeVisible();

  await page.getByRole("button", { name: "Navigate back" }).click();
  await expect(page.getByRole("tablist", { name: "Customize categories" })).toBeVisible();
  await page.getByRole("button", { name: "Navigate forward" }).click();
  await expect(page.getByRole("heading", { name: "Artifacts" })).toBeVisible();
});

test("menus, dialogs and modals open, act and close", async ({ page, consoleErrors }) => {
  void consoleErrors;
  const bridgeState = await mockBridge(page);
  await openApp(page);

  await page.getByRole("button", { name: "Open application menu" }).click();
  await expect(page.getByRole("menu", { name: "Application menu" })).toBeVisible();
  await page.getByRole("menuitem", { name: "File" }).click();
  await expect(page.getByRole("menu", { name: "File menu" })).toBeVisible();
  await page.getByRole("menuitem", { name: "New task" }).click();
  await expect(page.locator(".keel-notices")).toContainText("New task created in Cowork");
  await expect(page.getByRole("menu", { name: "File menu" })).toHaveCount(0);
  expect(bridgeState.requests.some((r) => r.method === "POST" && r.path === "bots")).toBe(true);

  await page.getByRole("button", { name: "User menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  const signOut = page.getByRole("dialog", { name: "Sign out" });
  await expect(signOut).toContainText("nothing to sign out of");
  await signOut.getByRole("button", { name: "Close dialog" }).click();
  await expect(signOut).toHaveCount(0);

  await page.getByRole("button", { name: "User menu" }).click();
  await page.getByRole("menuitem", { name: "Edit sidebar" }).click();
  const edit = page.getByRole("dialog", { name: "Edit sidebar" });
  await edit.locator("label.keel-toggle").filter({ hasText: "Routines" }).click();
  await expect(edit.getByRole("checkbox", { name: "Routines" })).toBeChecked();
  await edit.getByRole("button", { name: "Done" }).click();
  await expect(edit).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Chat navigation" }).getByRole("button", { name: "Routines" })).toBeVisible();

  await page.getByRole("navigation", { name: "Chat navigation" }).getByRole("button", { name: "Projects" }).click();
  await page.getByRole("button", { name: "New project" }).click();
  const project = page.getByRole("dialog", { name: "Create a new project" });
  await project.getByRole("button", { name: /Start from scratch/ }).click();
  await expect(project).toContainText("no endpoint that creates a new folder");
  await project.getByRole("button", { name: "Use an existing folder" }).click();
  await project.getByLabel("Absolute folder path").fill("C:\\work\\demo");
  await project.getByRole("button", { name: "Add folder" }).click();
  await expect(page.locator(".keel-notices")).toContainText("Project added");
  expect(bridgeState.requests.some((r) => r.method === "POST" && r.path === "projects")).toBe(true);
});

test("scheduled tasks create a real routine through the bridge", async ({ page, consoleErrors }) => {
  void consoleErrors;
  const bridgeState = await mockBridge(page);
  await openApp(page);
  await page.getByRole("navigation", { name: "Chat navigation" }).getByRole("button", { name: "Scheduled" }).click();
  await page.getByRole("button", { name: /New task/ }).click();
  await page.getByRole("menuitem", { name: "Set up manually" }).click();
  await page.getByLabel("Name *").fill("daily-code-review");
  await page.getByLabel("Description *").fill("Review yesterday's commits");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.locator(".keel-notices")).toContainText("Routine created by the bridge");
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
  expect(bridgeState.requests.some((r) => r.method === "POST" && r.path === "routines")).toBe(true);
});

test("every sidebar control is labelled and no control is a dead anchor", async ({ page, consoleErrors }) => {
  void consoleErrors;
  await mockBridge(page);
  await openApp(page);

  const unlabelled = await page.locator("aside.keel-sidebar button").evaluateAll((nodes) =>
    nodes.filter((node) => !(node.getAttribute("aria-label") || node.textContent || "").trim()).length);
  expect(unlabelled).toBe(0);
  await expect(page.locator('aside.keel-sidebar a[href="#"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Get Keel Desktop" })).toBeVisible();
});
