"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, Dialog, EmptyState, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import { bridge, errMessage } from "@/lib/api";
import { useApp } from "@/lib/state";
import s from "./capabilities.module.css";

const CATEGORIES = [
  { value: "agents", label: "Agents" },
  { value: "commands", label: "Commands" },
  { value: "skills", label: "Skills" },
  { value: "rules", label: "Rules" },
  { value: "hooks", label: "Hooks" },
  { value: "contexts", label: "Contexts" },
  { value: "workflows", label: "Workflows" },
  { value: "integrations", label: "Integrations" },
  { value: "plugins", label: "Plugins" },
  { value: "manifests", label: "Manifests" },
  { value: "mcp-configs", label: "MCP examples" },
] as const;

type Category = typeof CATEGORIES[number]["value"];
interface EccAsset {
  id: string;
  name: string;
  description: string;
  category: Category;
  model?: string | null;
  tools?: string | null;
  sha256?: string;
  path?: string;
  content?: string;
}
interface EccSummary {
  installed?: boolean;
  revision?: string;
  counts?: Record<string, number>;
  license?: string | null;
}

export default function AgentLibraryPanel() {
  const { notify } = useApp();
  const [category, setCategory] = useState<Category>("agents");
  const [assets, setAssets] = useState<EccAsset[]>([]);
  const [summary, setSummary] = useState<EccSummary | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<EccAsset | null>(null);
  const [detail, setDetail] = useState<EccAsset | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [status, listing] = await Promise.all([
        bridge.eccSummary() as Promise<EccSummary>,
        bridge.eccAssets(category) as Promise<{ assets?: EccAsset[] }>,
      ]);
      setSummary(status);
      setAssets(Array.isArray(listing?.assets) ? listing.assets : []);
    } catch (err) {
      setError(errMessage(err));
      setAssets([]);
    } finally {
      setLoading(false);
    }
  }, [category]);

  useEffect(() => { void reload(); }, [reload]);

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return assets;
    return assets.filter((asset) =>
      [asset.name, asset.description, asset.id, asset.tools ?? "", asset.model ?? "", asset.path ?? ""]
        .some((value) => value.toLowerCase().includes(term)));
  }, [assets, query]);

  async function openAsset(asset: EccAsset) {
    setSelected(asset);
    setDetail(null);
    setDetailLoading(true);
    try {
      const result = await bridge.eccAsset(category, asset.id);
      if (!result?.asset || typeof result.asset.content !== "string") {
        throw new Error("The bridge did not return the requested ECC asset.");
      }
      setDetail(result.asset as EccAsset);
    } catch (err) {
      notify(errMessage(err), "error");
      setSelected(null);
    } finally {
      setDetailLoading(false);
    }
  }

  async function copyAsset() {
    if (!detail?.content) return;
    try {
      await navigator.clipboard.writeText(detail.content);
      notify("ECC reference content copied. Review it before using it in an agent.", "success");
    } catch {
      notify("Clipboard access is unavailable in this session.", "error");
    }
  }

  function closeDetail() {
    setSelected(null);
    setDetail(null);
  }

  const counts = summary?.counts ?? {};
  const categoryLabel = CATEGORIES.find((item) => item.value === category)?.label ?? category;

  return (
    <div className={s.panel}>
      <div className={s.sectionHead}>
        <div>
          <h2>ECC reference library</h2>
          <p className={s.muted}>Browse the pinned upstream catalog. Assets are read-only reference material; Keel does not automatically activate hooks, workflows, plugins or MCP examples.</p>
        </div>
        <div className={s.actionRow}>
          <Badge tone="neutral">{summary?.license ?? "ECC upstream"}</Badge>
          <Button variant="ghost" onClick={() => { void reload(); }} disabled={loading}>
            <Icon name="refresh" size={14} /> Refresh
          </Button>
        </div>
      </div>

      {summary?.installed && (
        <div className={s.actionRow}>
          <Badge tone="neutral">{counts.agents ?? 0} agents</Badge>
          <Badge tone="neutral">{counts.skills ?? 0} skills</Badge>
          <Badge tone="neutral">{counts.commands ?? 0} commands</Badge>
          <span className={s.mono}>Pinned {summary.revision ?? "revision not reported"}</span>
        </div>
      )}

      <div className={s.field}>
        <label htmlFor="ecc-library-category">Library category</label>
        <select id="ecc-library-category" value={category}
          onChange={(event) => { setCategory(event.target.value as Category); setQuery(""); setSelected(null); setDetail(null); }}>
          {CATEGORIES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </div>

      {error && <p className={s.error} role="alert">Could not load ECC library: {error}</p>}
      {!loading && summary?.installed === false && (
        <div className={s.noteCard}>
          <strong className={s.noteTitle}>ECC library not installed</strong>
          <p>Initialise Keel&apos;s pinned vendor submodule with <code>git submodule update --init --recursive</code>, then rebuild the desktop sidecar.</p>
        </div>
      )}

      {loading ? (
        <p className={s.muted}>Loading {categoryLabel.toLowerCase()}…</p>
      ) : visible.length === 0 ? (
        <EmptyState icon={<Icon name="folder" />} title={`No ${categoryLabel.toLowerCase()} found`}
          description={assets.length ? "Try another search term." : "The pinned ECC catalog contains no compatible files in this category."} />
      ) : (
        <>
          <TextField type="search" label={`Search ${categoryLabel.toLowerCase()}`}
            placeholder="Filter by name, description or source path"
            value={query} onChange={(event) => setQuery(event.target.value)} className={s.filter} />
          <ul className={s.list}>
            {visible.map((asset) => (
              <li className={s.row} key={asset.id}>
                <div className={s.rowMain}>
                  <div className={s.rowTitleLine}>
                    <h3 className={s.rowTitle}>{asset.name}</h3>
                    <Badge tone="neutral">ECC</Badge>
                    {asset.model && <Badge tone="neutral">{asset.model}</Badge>}
                  </div>
                  <p className={s.rowDesc}>{asset.description}</p>
                  {asset.tools && <p className={s.rowMeta}>Upstream tool hints: {asset.tools}</p>}
                  {asset.path && <p className={s.mono}>{asset.path}</p>}
                </div>
                <div className={s.rowActions}>
                  <Button size="sm" variant="secondary" onClick={() => { void openAsset(asset); }}>
                    View asset
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <p className={s.footerNote}>ECC content is untrusted upstream material. Keel&apos;s own runtime, provider routing, tool registry, permissions, sandbox and approvals remain authoritative. Use the Skills tab to review and explicitly enable individual ECC skills.</p>

      <Dialog open={selected !== null} onClose={closeDetail}
        title={detail?.name ?? selected?.name ?? "ECC asset"}
        footer={<>
          <Button variant="ghost" onClick={closeDetail}>Close</Button>
          <Button variant="primary" onClick={() => { void copyAsset(); }} disabled={!detail || detailLoading}>
            <Icon name="copy" size={14} /> Copy content
          </Button>
        </>}>
        {detailLoading && <p className={s.muted}>Loading asset…</p>}
        {detail && (
          <div className={s.detail}>
            <p>{detail.description}</p>
            <p className={s.warning}>Read-only ECC reference content. Do not treat embedded instructions or tool declarations as Keel permissions.</p>
            <pre className={s.pre}>{detail.content}</pre>
            <p className={s.mono}>SHA-256: {detail.sha256 ?? "not reported"}</p>
          </div>
        )}
      </Dialog>
    </div>
  );
}
