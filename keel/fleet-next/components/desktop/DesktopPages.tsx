"use client";

// Desktop-style pages mounted inside the Cowork / Code surfaces. Every list is
// fetched from the bridge; where Keel has no endpoint we say so and offer a
// real navigation instead of rendering invented rows.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, bridge, errMessage, isBridgeUnavailable } from "@/lib/api";
import { useApp } from "@/lib/state";
import type { DesktopPage, Surface } from "@/lib/types";
import { Icon, type IconName } from "@/components/icons";
import { Badge, Button, Dialog, EmptyState } from "@/components/ui";
import s from "./desktop.module.css";

export interface DesktopPagesProps {
  page: DesktopPage;
  onPage: (page: DesktopPage) => void;
  onSurface: (surface: Surface) => void;
  onCapabilities: () => void;
  onNewProject: () => void;
  onOpenProject: (id: string) => void;
  onPrefill: (text: string) => void;
}

interface ListState<T> {
  items: T[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}

function useBridgeList<T>(key: string, normalize: (value: unknown) => T[]): ListState<T> {
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const normalizeRef = useRef(normalize);
  normalizeRef.current = normalize;

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    void (async () => {
      try {
        const result = await api<unknown>(key);
        if (alive) setItems(normalizeRef.current(result));
      } catch (err) {
        if (alive) {
          setItems([]);
          setError(isBridgeUnavailable(err) ? "The local bridge is unavailable." : errMessage(err));
        }
      } finally { if (alive) setLoading(false); }
    })();
    return () => { alive = false; };
  }, [key, tick]);

  return { items, loading, error, reload: () => setTick((t) => t + 1) };
}

const asArray = <T,>(value: unknown, key: string): T[] => {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const list = (value as Record<string, unknown>)[key];
    if (Array.isArray(list)) return list as T[];
  }
  return [];
};
const str = (value: unknown): string => typeof value === "string" ? value : value == null ? "" : String(value);

interface ProjectView { id: string; name: string; path: string; trusted: boolean; created: string; }
interface LibraryView { id: string; name: string; type: string; size?: number; created: string; }
interface RoutineView { id: string; name: string; schedule: string; next_run: string; enabled: boolean; }
interface SkillView { id: string; name: string; description: string; source: string; enabled: boolean; }
interface ConnectorView { id: string; name: string; type: string; state: string; enabled: boolean; }
interface BotView { id: string; name: string; }

const normalizeProjects = (v: unknown): ProjectView[] => asArray<Record<string, unknown>>(v, "projects").map((raw) => ({
  id: str(raw.id ?? raw.path), name: str(raw.name), path: str(raw.path),
  trusted: raw.trusted === true || raw.trusted === 1, created: str(raw.created ?? raw.created_at),
})).filter((p) => !!p.id);
const normalizeLibrary = (v: unknown): LibraryView[] => asArray<Record<string, unknown>>(v, "files").map((raw) => ({
  id: str(raw.id), name: str(raw.name), type: str(raw.type),
  size: typeof raw.size === "number" ? raw.size : undefined, created: str(raw.created ?? raw.created_at),
})).filter((f) => !!f.id);
const normalizeRoutines = (v: unknown): RoutineView[] => asArray<Record<string, unknown>>(v, "routines").map((raw) => ({
  id: str(raw.id), name: str(raw.name ?? raw.id), schedule: str(raw.schedule),
  next_run: str(raw.next_run), enabled: raw.enabled === true || raw.enabled === 1,
})).filter((r) => !!r.id);
const normalizeSkills = (v: unknown): SkillView[] => asArray<Record<string, unknown>>(v, "skills").map((raw) => ({
  id: str(raw.id ?? raw.name), name: str(raw.name ?? raw.id),
  description: str(raw.description), source: str(raw.source ?? raw.scope),
  enabled: raw.enabled === true || raw.enabled === 1,
})).filter((x) => !!x.id);
const normalizeConnectors = (v: unknown): ConnectorView[] => asArray<Record<string, unknown>>(v, "connectors").map((raw) => ({
  id: str(raw.id ?? raw.name), name: str(raw.name ?? raw.id), type: str(raw.type),
  state: str(raw.state), enabled: raw.enabled === true || raw.enabled === 1,
})).filter((x) => !!x.id);
const normalizeBots = (v: unknown): BotView[] => asArray<Record<string, unknown>>(v, "bots").map((raw) => ({
  id: str(raw.id), name: str(raw.name),
})).filter((x) => !!x.id);

function Page({ title, lead, tools, children }: {
  title: string; lead?: string; tools?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <div className={s.page}>
      <div className={s.pageInner}>
        <header className={s.pageHead}>
          <div><h1 className={s.pageTitle}>{title}</h1>{lead && <p className={s.pageLead}>{lead}</p>}</div>
          {tools && <div className={s.tools}>{tools}</div>}
        </header>
        {children}
      </div>
    </div>
  );
}

function LoadingRows() {
  return <p className={s.hint} role="status">Loading from the local bridge…</p>;
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className={s.empty} role="alert">
      <h3>Could not load this view</h3>
      <p>{message}</p>
      <Button size="sm" onClick={onRetry}><Icon name="refresh" size={14} /> Retry</Button>
    </div>
  );
}

function CardMenu({ id, items }: { id: string; items: Array<{ label: string; icon: IconName; danger?: boolean; run: () => void }> }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  return (
    <div ref={ref} style={{ position: "absolute", right: 9, top: 9 }}>
      <button type="button" className={s.dots} aria-label={`Actions for ${id}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name="more" size={15} />
      </button>
      {open && (
        <div className={`${s.popover} ${s.cardMenu}`} role="menu" aria-label={`Actions for ${id}`}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={`${s.menuItem} ${item.danger ? s.danger : ""}`}
              onClick={() => { setOpen(false); item.run(); }}
            >
              <Icon name={item.icon} size={14} /><span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function SearchBox({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className={s.searchBox}>
      <Icon name="search" size={15} />
      <input aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} placeholder="Search…" />
    </label>
  );
}

/* --------------------------------- projects -------------------------------- */

function ProjectsView({ onNewProject, onOpenProject }: { onNewProject: () => void; onOpenProject: (id: string) => void }) {
  const { notify } = useApp();
  const projects = useBridgeList<ProjectView>("projects", normalizeProjects);
  const [query, setQuery] = useState("");
  const [byName, setByName] = useState(false);
  const sorted = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = needle ? projects.items.filter((p) => `${p.name} ${p.path}`.toLowerCase().includes(needle)) : [...projects.items];
    return byName ? list.sort((a, b) => (a.name || a.path).localeCompare(b.name || b.path)) : list;
  }, [projects.items, query, byName]);

  const act = useCallback(async (label: string, work: () => Promise<unknown>) => {
    try { await work(); notify(label, "success"); projects.reload(); }
    catch (err) { notify(errMessage(err), "error"); }
  }, [notify, projects]);

  return (
    <Page title="Projects" lead="Local folders Keel knows about. Files stay on this machine."
      tools={<>
        <SearchBox value={query} onChange={setQuery} label="Search projects" />
        <Button size="sm" variant="ghost" aria-label="Sort projects" aria-pressed={byName} onClick={() => setByName((v) => !v)}><Icon name="filter" size={14} /></Button>
        <Button variant="primary" size="sm" onClick={onNewProject}><Icon name="plus" size={14} /> New project</Button>
      </>}>
      {projects.loading && <LoadingRows />}
      {!projects.loading && projects.error && <ErrorState message={projects.error} onRetry={projects.reload} />}
      {!projects.loading && !projects.error && sorted.length === 0 && (
        <EmptyState icon={<Icon name="folder" size={28} />} title={query ? "No matching projects" : "No projects yet"}
          description={query ? "Try a different name or path." : "Add a folder on this machine to start a project. Keel asks for trust before reading any file."}
          action={<Button variant="primary" onClick={onNewProject}><Icon name="plus" size={15} /> New project</Button>} />
      )}
      {sorted.length > 0 && (
        <div className={s.cardGrid}>
          {sorted.map((project) => (
            <article key={project.id} className={s.card}>
              <CardMenu id={project.name || project.id} items={[
                { label: "Open in Code", icon: "code", run: () => onOpenProject(project.id) },
                { label: project.trusted ? "Revoke trust" : "Trust folder", icon: "shield", run: () => { void act(project.trusted ? "Trust revoked." : "Folder trusted.", () => bridge.trustProject(project.id, !project.trusted)); } },
                { label: "Remove from Keel", icon: "trash", danger: true, run: () => { void act("Project removed. Files on disk were untouched.", () => bridge.removeProject(project.id)); } },
              ]} />
              <div className={s.cardTitle}>{project.name || project.path || project.id}</div>
              <div className={s.cardMeta}>{project.path || "Path not reported by the bridge"}</div>
              <div className={s.cardMeta}>
                <Badge tone={project.trusted ? "success" : "warning"} dot>{project.trusted ? "Trusted" : "Trust required"}</Badge>
              </div>
              <div className={s.cardActions}>
                <Button size="sm" onClick={() => onOpenProject(project.id)}>Open in Code</Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </Page>
  );
}

/* --------------------------------- artifacts -------------------------------- */

function ArtifactsView({ onPrefill }: { onPrefill: (text: string) => void }) {
  const { notify } = useApp();
  const library = useBridgeList<LibraryView>("library", normalizeLibrary);
  const bots = useBridgeList<BotView>("bots", normalizeBots);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [botId, setBotId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (!botId && bots.items.length) setBotId(bots.items[0].id); }, [bots.items, botId]);

  const submit = async () => {
    if (!file) { notify("Choose a file to upload.", "error"); return; }
    if (!botId) { notify("A real task is required before a file can be added to its library.", "error"); return; }
    setBusy(true);
    try {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? "").split(",")[1] ?? "");
        reader.onerror = () => reject(new Error("Could not read this file."));
        reader.readAsDataURL(file);
      });
      await bridge.uploadLibrary({ filename: file.name, bot_id: botId, content_base64: contentBase64, mime: file.type || undefined });
      notify("Artifact uploaded to the library.", "success");
      setUploadOpen(false); setFile(null); library.reload();
    } catch (err) { notify(errMessage(err), "error"); }
    finally { setBusy(false); }
  };

  const remove = async (id: string) => {
    try { await bridge.deleteLibrary(id); notify("Artifact removed.", "success"); library.reload(); }
    catch (err) { notify(errMessage(err), "error"); }
  };

  const visible = library.items.filter((item) => `${item.name} ${item.type}`.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <Page title="Artifacts" lead="Files stored by the local bridge. Uploads attach to a real task."
      tools={<>
        <SearchBox value={query} onChange={setQuery} label="Search artifacts" />
        <Button variant="primary" size="sm" onClick={() => setUploadOpen(true)}><Icon name="plus" size={14} /> New artifact</Button>
      </>}>
      {library.loading && <LoadingRows />}
      {!library.loading && library.error && <ErrorState message={library.error} onRetry={library.reload} />}
      {!library.loading && !library.error && visible.length === 0 && (
        <EmptyState icon={<Icon name="library" size={28} />} title={query ? "No matching artifacts" : "Create your first artifact"}
          description={query ? "Try another search term." : "Upload a file to an existing task, or use a prompt to create one in Cowork."}
          action={<Button variant="primary" onClick={() => setUploadOpen(true)}>Upload a file</Button>} />
      )}
      {visible.length > 0 && (
        <div className={s.listRow} style={{ display: "block", padding: 0 }}>
          {visible.map((item) => (
            <div key={item.id} className={s.listRow}>
              <span className={s.listIcon}><Icon name={/^(image|pdf)/.test(item.type) ? "file" : "library"} size={17} /></span>
              <div className={s.listBody}>
                <b>{item.name || item.id}</b>
                <p>{item.type || "Type not reported"}{typeof item.size === "number" ? ` · ${item.size} bytes` : ""}</p>
              </div>
              <div className={s.tools}>
                <a className="keel-btn keel-btn--ghost keel-btn--sm" href={bridge.downloadUrl(item.id)} download>Download</a>
                <Button size="sm" variant="ghost" onClick={() => { void remove(item.id); }}>Delete</Button>
              </div>
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: 18 }}>
        <Button variant="ghost" size="sm" onClick={() => onPrefill("What needs my attention? Create an artifact from my workspace notes.")}>
          <Icon name="spark" size={14} /> Use an artifact idea in Cowork
        </Button>
      </div>

      <Dialog open={uploadOpen} onClose={() => setUploadOpen(false)} title="New artifact"
        footer={<>
          <Button variant="ghost" onClick={() => setUploadOpen(false)}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>Upload</Button>
        </>}>
        <p className={s.dialogText}>The bridge stores uploaded files in a task&apos;s library. Choose a real task and a file.</p>
        {bots.error && <p className={s.errorBox} role="alert">{bots.error}</p>}
        <div className={s.field}>
          <label htmlFor="artifact-bot">Task</label>
          <select id="artifact-bot" className={s.input} value={botId} onChange={(e) => setBotId(e.target.value)}>
            {bots.items.length === 0 && <option value="">{bots.loading ? "Loading tasks…" : "No tasks available"}</option>}
            {bots.items.map((bot) => <option key={bot.id} value={bot.id}>{bot.name || bot.id}</option>)}
          </select>
        </div>
        <div className={s.field}>
          <label htmlFor="artifact-file">File</label>
          <input id="artifact-file" ref={inputRef} type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </div>
      </Dialog>
    </Page>
  );
}

/* -------------------------------- scheduled -------------------------------- */

const TEMPLATES: Array<{ icon: IconName; title: string; description: string; schedule: string; prompt: string }> = [
  { icon: "sun", title: "Daily briefing", description: "What needs your attention today across your workspace.", schedule: "Weekdays at 8:00 AM", prompt: "Give me a daily briefing of what needs attention in my workspace." },
  { icon: "library", title: "Inbox triage", description: "Categorize your inbox and draft replies to anything urgent.", schedule: "Weekdays at 8:00 AM", prompt: "Triage my inbox and draft replies to anything urgent." },
  { icon: "tasks", title: "Meeting prep", description: "A short brief on attendees, context and agenda before each meeting.", schedule: "Weekdays at 8:00 AM", prompt: "Prepare a short brief for my next meeting: attendees, context and agenda." },
  { icon: "tasks", title: "Weekly review", description: "A Friday summary of what happened this week.", schedule: "Every Friday at 4:00 PM", prompt: "Summarize what happened this week and list what needs follow-up." },
  { icon: "spark", title: "Content ideas", description: "Draft a few post ideas from the latest notes in your workspace.", schedule: "Weekly", prompt: "Draft three post ideas from the latest notes in my workspace." },
  { icon: "clock", title: "Monitor a topic", description: "Watch for news or mentions of a topic you care about.", schedule: "Custom schedule", prompt: "Watch for news or mentions of a topic I care about and summarize what changed." },
];

function ScheduledView({ onPage, onPrefill }: { onPage: (page: DesktopPage) => void; onPrefill: (text: string) => void }) {
  const { notify } = useApp();
  const routines = useBridgeList<RoutineView>("routines", normalizeRoutines);
  const [newOpen, setNewOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [keepAwake, setKeepAwake] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    void bridge.keepAwake().then((value) => { if (alive) setKeepAwake(value === true); }).catch(() => { if (alive) setKeepAwake(null); });
    return () => { alive = false; };
  }, []);

  const toggleAwake = async (next: boolean) => {
    try {
      await bridge.keepAwake(next);
      setKeepAwake(next);
      notify(next ? "Keep-awake enabled." : "Keep-awake disabled.", "success");
    } catch (err) { notify(errMessage(err), "error"); }
  };

  const visibleRoutines = routines.items.filter((routine) =>
    `${routine.name} ${routine.schedule}`.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <Page title="Scheduled tasks" lead="Run tasks on a schedule or whenever you need them."
      tools={<>
        <SearchBox value={query} onChange={setQuery} label="Search scheduled tasks" />
        <div style={{ position: "relative" }}>
          <Button variant="primary" size="sm" aria-expanded={newOpen} onClick={() => setNewOpen((v) => !v)}>New task ▾</Button>
          {newOpen && (
            <div className={`${s.popover} ${s.cardMenu}`} role="menu" aria-label="New task options" style={{ right: 0, top: 36, left: "auto" }}>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => {
                setNewOpen(false);
                window.dispatchEvent(new CustomEvent("keel:routine-prefill", { detail: "Create a routine that reviews my workspace every weekday." }));
                onPage("routine-form");
              }}>
                <Icon name="cowork" size={14} />Create with Keel
              </button>
              <button type="button" role="menuitem" className={s.menuItem} onClick={() => { setNewOpen(false); onPage("routine-form"); }}>
                <Icon name="settings" size={14} />Set up manually
              </button>
            </div>
          )}
        </div>
      </>}>
      <div className={s.banner}>
        <span><Icon name="info" size={15} />Scheduled routines run on this machine while it is awake and online.</span>
        <label style={{ display: "flex", alignItems: "center", gap: 9, color: "var(--k-muted)" }}>
          Keep awake
          <input type="checkbox" aria-label="Keep this computer awake" checked={keepAwake === true} onChange={(e) => void toggleAwake(e.target.checked)} />
        </label>
      </div>
      {routines.loading && <LoadingRows />}
      {!routines.loading && routines.error && <ErrorState message={routines.error} onRetry={routines.reload} />}
      {!routines.loading && !routines.error && visibleRoutines.length === 0 && (
        <div className={s.empty}><h3>{query ? "No matching tasks" : "No scheduled tasks yet."}</h3><p>Create a routine from a template below, or ask Keel to set one up.</p></div>
      )}
      {visibleRoutines.length > 0 && (
        <div className={s.cardGrid}>
          {visibleRoutines.map((routine) => (
            <article key={routine.id} className={s.card}>
              <div className={s.cardTitle}>{routine.name}</div>
              <div className={s.cardMeta}>{routine.schedule || "Schedule not reported"}{routine.next_run ? ` · next ${routine.next_run}` : ""}</div>
              <div className={s.cardMeta}><Badge tone={routine.enabled ? "success" : "neutral"} dot>{routine.enabled ? "Enabled" : "Disabled"}</Badge></div>
            </article>
          ))}
        </div>
      )}
      <section aria-label="Routine starters" style={{ marginTop: 30 }}>
        <h2 className={s.pageLead} style={{ fontWeight: 600, marginBottom: 6 }}>Starter prompts</h2>
        <p className={s.pageLead}>These are prompts, not existing tasks. Choosing one opens Cowork with the text ready to edit.</p>
        <div className={s.templates}>
          {TEMPLATES.map((template) => (
            <button key={template.title} type="button" className={s.template} onClick={() => onPrefill(template.prompt)}>
              <span className={s.templateIcon}><Icon name={template.icon} size={17} /></span>
              <span><b>{template.title}</b><p>{template.description}</p><small><Icon name="clock" size={12} />{template.schedule}</small></span>
            </button>
          ))}
        </div>
      </section>
    </Page>
  );
}

/* -------------------------------- customize -------------------------------- */

type CustomTab = "skills" | "connectors" | "plugins";

function CustomizeView({ onCapabilities }: { onCapabilities: () => void }) {
  const skills = useBridgeList<SkillView>("skills", normalizeSkills);
  const connectors = useBridgeList<ConnectorView>("connectors", normalizeConnectors);
  const [tab, setTab] = useState<CustomTab>("skills");
  const [query, setQuery] = useState("");

  const list = tab === "skills" ? skills : tab === "connectors" ? connectors : { items: [], loading: false, error: null, reload: () => {} };
  const searchable = (item: SkillView | ConnectorView) =>
    [item.id, item.name, ...("description" in item ? [item.description] : []), ...("type" in item ? [item.type] : [])].join(" ").toLowerCase();
  const visible = list.items.filter((item) => searchable(item).includes(query.trim().toLowerCase())) as typeof list.items;

  return (
    <Page title="Customize" lead="Capabilities reported by the local bridge."
      tools={<>
        <SearchBox value={query} onChange={setQuery} label="Search capabilities" />
        <Button size="sm" onClick={onCapabilities}><Icon name="capabilities" size={14} /> Open Capabilities</Button>
      </>}>
      <div className={s.tabs} role="tablist" aria-label="Customize categories">
        {(["skills", "connectors", "plugins"] as CustomTab[]).map((value) => (
          <button key={value} type="button" role="tab" className={s.tab} aria-selected={tab === value} onClick={() => setTab(value)}>
            {value[0].toUpperCase() + value.slice(1)}
          </button>
        ))}
      </div>
      {tab === "plugins" ? (
        <EmptyState icon={<Icon name="capabilities" size={28} />} title="No plugin registry in this build"
          description="The bridge does not expose a plugin catalogue. Workflows and extensions are managed in Capabilities."
          action={<Button onClick={onCapabilities}>Open Capabilities</Button>} />
      ) : list.loading ? <LoadingRows />
        : list.error ? <ErrorState message={list.error} onRetry={list.reload} />
          : visible.length === 0 ? (
            <EmptyState icon={<Icon name={tab === "skills" ? "spark" : "link"} size={28} />} title={query ? "No matches" : `No ${tab} yet`}
              description={query ? "Try another search term." : `The bridge has not reported any ${tab}. Manage them in Capabilities.`}
              action={<Button onClick={onCapabilities}>Open Capabilities</Button>} />
          ) : (
            <div>
              {visible.map((item: SkillView | ConnectorView) => (
                <div key={item.id} className={s.listRow}>
                  <span className={s.listIcon}><Icon name={tab === "skills" ? "spark" : "link"} size={17} /></span>
                  <div className={s.listBody}>
                    <b>{"description" in item && item.description ? item.description.split("\n")[0] : item.name}</b>
                    <p>{tab === "skills" ? `Source: ${(item as SkillView).source || "not reported"}` : `Type: ${(item as ConnectorView).type || "not reported"}`}</p>
                  </div>
                  <div className={s.listMeta}><Badge tone={item.enabled ? "success" : "neutral"} dot>{item.enabled ? "Enabled" : "Disabled"}</Badge></div>
                </div>
              ))}
            </div>
          )}
    </Page>
  );
}

/* --------------------------------- routines --------------------------------- */

function RoutinesView({ onPage }: { onPage: (page: DesktopPage) => void }) {
  const { notify } = useApp();
  const routines = useBridgeList<RoutineView>("routines", normalizeRoutines);
  const [busyId, setBusyId] = useState<string | null>(null);

  const action = async (id: string, actionName: "run" | "enable" | "disable" | "pause" | "resume", label: string) => {
    setBusyId(id);
    try { await bridge.routineAction(id, actionName); notify(label, "success"); routines.reload(); }
    catch (err) { notify(errMessage(err), "error"); }
    finally { setBusyId(null); }
  };

  return (
    <Page title="Routines" lead="Recurring work stored by the local bridge."
      tools={<Button variant="primary" size="sm" onClick={() => onPage("routine-form")}><Icon name="plus" size={14} /> New routine</Button>}>
      {routines.loading && <LoadingRows />}
      {!routines.loading && routines.error && <ErrorState message={routines.error} onRetry={routines.reload} />}
      {!routines.loading && !routines.error && routines.items.length === 0 && (
        <EmptyState icon={<Icon name="routine" size={28} />} title="No routines yet"
          description="Create a routine to run a prompt on a schedule. It stays on this machine."
          action={<Button variant="primary" onClick={() => onPage("routine-form")}>New routine</Button>} />
      )}
      {routines.items.length > 0 && (
        <div className={s.cardGrid}>
          {routines.items.map((routine) => (
            <article key={routine.id} className={s.card}>
              <div className={s.cardTitle}>{routine.name}</div>
              <div className={s.cardMeta}>{routine.schedule || "Manual"}{routine.next_run ? ` · next ${routine.next_run}` : ""}</div>
              <div className={s.cardActions}>
                <Button size="sm" loading={busyId === routine.id} onClick={() => void action(routine.id, "run", "Routine started.")}><Icon name="play" size={13} /> Run now</Button>
                <Button size="sm" variant="ghost" loading={busyId === routine.id} onClick={() => void action(routine.id, routine.enabled ? "disable" : "enable", routine.enabled ? "Routine disabled." : "Routine enabled.")}>
                  {routine.enabled ? "Disable" : "Enable"}
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </Page>
  );
}

const SCHEDULES = ["Manual", "Hourly", "Daily", "Weekdays", "Weekly"] as const;

function RoutineForm({ onPage, prefill }: { onPage: (page: DesktopPage) => void; prefill: string }) {
  const { notify } = useApp();
  const [name, setName] = useState("");
  const [description, setDescription] = useState(prefill ? "Created from a Keel prompt" : "");
  const [instructions, setInstructions] = useState(prefill);
  const [schedule, setSchedule] = useState<string>("Daily");
  const [at, setAt] = useState("09:00");
  const [folder, setFolder] = useState("");
  const [folderOn, setFolderOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (!name.trim()) { setError("Give the routine a name."); return; }
    if (!description.trim()) { setError("Add a short description."); return; }
    setBusy(true); setError(null);
    try {
      await bridge.createRoutine({
        name: name.trim(), description: description.trim(), instructions: instructions.trim(),
        schedule: schedule.toLowerCase(), at, ...(folderOn && folder.trim() ? { path: folder.trim() } : {}),
      });
      notify("Routine created by the bridge.", "success");
      onPage("routines");
    } catch (err) { setError(errMessage(err)); }
    finally { setBusy(false); }
  };

  return (
    <div className={s.page}>
      <div className={s.pageInner}>
        <div className={s.crumb}>Routines <span>/</span> {prefill ? "Create with Keel" : "New local routine"}</div>
        <div className={s.form}>
          <div className={s.formNote}><Icon name="info" size={15} /><span>Routines are stored by the local bridge. They run only while this machine is awake and online.</span></div>
          <div className={s.field}><label htmlFor="routine-name">Name *</label><input id="routine-name" className={s.input} value={name} onChange={(e) => setName(e.target.value)} placeholder="daily-code-review" /></div>
          <div className={s.field}><label htmlFor="routine-desc">Description *</label><input id="routine-desc" className={s.input} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Review yesterday's commits and flag anything concerning" /></div>
          <div className={s.field}><label htmlFor="routine-instructions">Instructions</label><textarea id="routine-instructions" className={s.textarea} value={instructions} onChange={(e) => setInstructions(e.target.value)} /></div>
          <div className={s.toggleRow}>
            <input id="routine-folder" type="checkbox" checked={folderOn} onChange={(e) => setFolderOn(e.target.checked)} />
            <label htmlFor="routine-folder">Use a folder on this computer</label>
            {folderOn && <input className={s.input} aria-label="Routine folder path" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="C:\\work\\my-project" />}
          </div>
          <div className={s.toggleRow}>
            <input id="routine-worktree" type="checkbox" disabled />
            <label htmlFor="routine-worktree" style={{ color: "var(--k-muted)" }}>Worktree (not exposed by this bridge build)</label>
          </div>
          <div className={s.field}><label>Schedule</label>
            <div className={s.pills} role="group" aria-label="Schedule">
              {SCHEDULES.map((value) => (
                <button key={value} type="button" className={s.pill} aria-pressed={schedule === value} onClick={() => setSchedule(value)}>{value}</button>
              ))}
            </div>
          </div>
          {schedule !== "Manual" && (
            <div className={s.field}><label htmlFor="routine-time">At</label><input id="routine-time" className={s.input} type="time" value={at} onChange={(e) => setAt(e.target.value)} style={{ maxWidth: 160 }} /></div>
          )}
          {error && <p className={s.errorBox} role="alert">{error}</p>}
          <div className={s.formActions}>
            <Button variant="ghost" onClick={() => onPage("routines")}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={() => void create()}>Create</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------- dispatcher -------------------------------- */

export default function DesktopPages(props: DesktopPagesProps) {
  const [prefill, setPrefill] = useState("");
  useEffect(() => {
    const onPrefill = (e: Event) => setPrefill(str((e as CustomEvent<string>).detail));
    window.addEventListener("keel:routine-prefill", onPrefill);
    return () => window.removeEventListener("keel:routine-prefill", onPrefill);
  }, []);

  const prefillAndOpen = (text: string) => {
    window.dispatchEvent(new CustomEvent("keel:prefill", { detail: text }));
    props.onPrefill(text);
  };

  switch (props.page) {
    case "projects": return <ProjectsView onNewProject={props.onNewProject} onOpenProject={props.onOpenProject} />;
    case "artifacts": return <ArtifactsView onPrefill={prefillAndOpen} />;
    case "scheduled": return <ScheduledView onPage={props.onPage} onPrefill={prefillAndOpen} />;
    case "customize": return <CustomizeView onCapabilities={props.onCapabilities} />;
    case "routines": return <RoutinesView onPage={props.onPage} />;
    case "routine-form": return <RoutineForm onPage={props.onPage} prefill={prefill} />;
    default: return null;
  }
}
