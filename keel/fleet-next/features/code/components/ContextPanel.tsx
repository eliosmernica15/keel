"use client";

import React, { useCallback, useEffect, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { asArray } from "../workspace";
import { Badge, Button, IconButton, SectionTitle } from "@/components/ui";
import { Icon } from "@/components/icons";
import s from "./ContextPanel.module.css";

interface ContextPanelProps {
  project: any;
}

function Fact({ label, value, missing }: { label: string; value?: string; missing?: string }) {
  return (
    <div className={s.fact}>
      <dt>{label}</dt>
      <dd>{value ? <span className={s.mono}>{value}</span> : <span className={s.notReported}>{String(missing ?? "not reported by bridge")}</span>}</dd>
    </div>
  );
}

export default function ContextPanel({ project }: ContextPanelProps) {
  const [providers, setProviders] = useState<string[]>([]);
  const [tokens, setTokens] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [promptHistory, setPromptHistory] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    Promise.allSettled([bridge.providers(), bridge.usage()]).then(([p, u]) => {
      if (!alive) return;
      const list = asArray<Record<string, unknown>>(p.status === "fulfilled" ? p.value : null, ["providers"])
        .filter((x) => x.configured === true || x.connected === true)
        .map((x) => String(x.name ?? x.id ?? ""));
      setProviders(list.filter(Boolean));
      if (u.status === "fulfilled") {
        const o = (u.value ?? {}) as Record<string, unknown>;
        const usage = (o.usage && typeof o.usage === "object" ? o.usage : o) as Record<string, unknown>;
        const input = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
        const output = typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
        if (input !== undefined || output !== undefined) {
          setTokens(`${(input ?? 0).toLocaleString()} in / ${(output ?? 0).toLocaleString()} out`);
        }
      }
      setLoaded(true);
    });
    return () => { alive = false; };
  }, []);

  const model = typeof project?.model === "string" && project.model ? project.model : undefined;

  const handlePromptSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    setPromptHistory((prev) => [prompt, ...prev.slice(0, 9)]);
    // In a real implementation, this would send the prompt to the bridge
    setPrompt("");
  }, [prompt]);

  return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Context</h3>
          <p className={s.muted}>Facts from the bridge only</p>
        </div>
        <IconButton label="Refresh" onClick={() => { setLoaded(false); window.dispatchEvent(new CustomEvent("keel:refresh-context")); }}>
          <Icon name="refresh" size={15} />
        </IconButton>
      </div>

      <div className={s.content}>
        <SectionTitle>Workspace</SectionTitle>
        <dl className={s.factList}>
          <Fact label="Project" value={project?.name} missing="no project selected" />
          <Fact label="Absolute path" value={project?.path} missing="not reported by bridge" />
          <Fact label="Project model" value={model} />
          <Fact label="Permission mode" missing="not reported by this bridge endpoint" />
          <Fact label="Trust state" value={project?.trusted ? "trusted" : "not trusted"} missing="unknown" />
        </dl>

        <SectionTitle>Model / Provider</SectionTitle>
        {!loaded ? (
          <p className={s.hint}>Reading bridge state…</p>
        ) : providers.length ? (
          <ul className={s.simpleList}>
            {providers.map((p) => <li key={p}>{p}</li>)}
          </ul>
        ) : (
          <p className={s.hint}>No configured provider was reported by the bridge.</p>
        )}

        <SectionTitle>Tokens</SectionTitle>
        {!loaded ? (
          <p className={s.hint}>Reading bridge state…</p>
        ) : tokens ? (
          <p className={s.mono}>{tokens}<span className={s.muted}> (session total, as reported)</span></p>
        ) : (
          <p className={s.hint}>Token counts were not reported by the bridge.</p>
        )}

        <SectionTitle>Prompt Inspector</SectionTitle>
        <form onSubmit={handlePromptSubmit} className={s.promptForm}>
          <label htmlFor="prompt-input" className="sr-only">Prompt to inspect</label>
          <textarea
            id="prompt-input"
            className={s.promptInput}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Enter a prompt to analyze…"
            rows={4}
            spellCheck={false}
          />
          <div className={s.promptActions}>
            <Button variant="primary" type="submit" disabled={!prompt.trim()}>
              <Icon name="search" size={14} /> Analyze
            </Button>
            <Button variant="ghost" type="button" onClick={() => setPrompt("")}>Clear</Button>
          </div>
        </form>

        {promptHistory.length > 0 && (
          <div className={s.promptHistory}>
            <h5>Recent prompts</h5>
            <ul className={s.simpleList}>
              {promptHistory.map((p, i) => (
                <li key={i} onClick={() => setPrompt(p)} style={{ cursor: "pointer" }}>
                  <span className={s.mono}>{p.slice(0, 100)}{p.length > 100 ? "…" : ""}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <SectionTitle>Bridge Endpoints</SectionTitle>
        <ul className={s.simpleList}>
          <li><span className={s.mono}>/api/bridge/projects</span> — list projects</li>
          <li><span className={s.mono}>/api/bridge/project/:id/tree</span> — file tree</li>
          <li><span className={s.mono}>/api/bridge/project/:id/read</span> — read file</li>
          <li><span className={s.mono}>/api/bridge/project/:id/write</span> — write file</li>
          <li><span className={s.mono}>/api/bridge/project/:id/review</span> — git status/diff</li>
          <li><span className={s.mono}>/api/bridge/terminal/exec</span> — execute command</li>
          <li><span className={s.mono}>/api/bridge/providers</span> — provider status</li>
          <li><span className={s.mono}>/api/bridge/usage</span> — token usage</li>
        </ul>
      </div>
    </div>
  );
}