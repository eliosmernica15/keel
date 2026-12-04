"use client";

import React, { useState } from "react";
import { Icon, IconButton } from "@/components/icons";
import { Button, Badge } from "@/components/ui";
import { bridge } from "@/lib/api";
import type { LibraryView, RowView } from "./shared";
import s from "./cowork.module.css";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const TEXT_EXT = /\.(md|txt|json|yaml|yml|toml|csv|log|py|js|ts|tsx|jsx|html|css|scss|rs|go|java|kt|swift|php|rb|sh|sql|xml|ini|cfg)$/i;

interface DeliverableItem {
  id: string;
  name?: string;
  type?: string;
  size?: number;
  created?: string;
  previewUrl?: string;
  downloadUrl?: string;
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImage(name?: string, type?: string): boolean {
  return IMAGE_EXT.test(name ?? "") || /^image\//i.test(type ?? "");
}

function isText(name?: string, type?: string): boolean {
  return TEXT_EXT.test(name ?? "") || /^text\//i.test(type ?? "");
}

export interface DeliverablesCardProps {
  /** Library items from the bridge */
  library: LibraryView[];
  /** Deliverables from the current turn (if any) */
  turnDeliverables?: RowView[];
  /** Current bot ID for context */
  botId?: string | null;
  /** Title for the card */
  title?: string;
  /** Maximum number of items to show before collapsing */
  maxVisible?: number;
  /** Whether this is a per-turn card (more compact) */
  perTurn?: boolean;
}

export default function DeliverablesCard({
  library,
  turnDeliverables,
  botId,
  title = "Deliverables",
  maxVisible = 8,
  perTurn = false,
}: DeliverablesCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewType, setPreviewType] = useState<"image" | "text" | null>(null);
  const [previewContent, setPreviewContent] = useState<string>("");

  // Collect all deliverables: library + turn-specific
  const allItems: DeliverableItem[] = React.useMemo(() => {
    const items: DeliverableItem[] = [];

    // Add turn-specific deliverables first (most recent)
    if (turnDeliverables) {
      for (const row of turnDeliverables) {
        const files = Array.isArray(row.body.files) ? row.body.files : null;
        if (files) {
          for (const f of files) {
            if (!f || typeof f !== "object") continue;
            const id = String(f.id ?? "");
            const name = String(f.name ?? f.path ?? `file`);
            const type = String(f.type ?? f.mime ?? "");
            if (id) {
              items.push({
                id,
                name,
                type,
                size: typeof f.size === "number" ? f.size : undefined,
                created: String(f.created_at ?? row.ts ?? ""),
                previewUrl: bridge.previewUrl(id),
                downloadUrl: bridge.downloadUrl(id),
              });
            }
          }
        }
      }
    }

    // Add library items (avoid duplicates)
    const seen = new Set(items.map((i) => i.id));
    for (const f of library) {
      if (seen.has(f.id)) continue;
      items.push({
        id: f.id,
        name: f.name,
        type: f.type,
        size: f.size,
        created: f.created,
        previewUrl: bridge.previewUrl(f.id),
        downloadUrl: bridge.downloadUrl(f.id),
      });
    }

    return items;
  }, [library, turnDeliverables]);

  const visibleItems = expanded ? allItems : allItems.slice(0, maxVisible);
  const hiddenCount = allItems.length - visibleItems.length;

  const handlePreview = async (item: DeliverableItem) => {
    if (isImage(item.name, item.type)) {
      setPreviewType("image");
      setPreviewContent(item.previewUrl ?? "");
      setPreviewId(item.id);
    } else if (isText(item.name, item.type) && item.previewUrl) {
      try {
        const response = await fetch(item.previewUrl);
        if (response.ok) {
          const text = await response.text();
          setPreviewType("text");
          setPreviewContent(text.slice(0, 50000)); // Limit preview size
          setPreviewId(item.id);
        }
      } catch {
        // Fallback to download
        window.open(item.downloadUrl, "_blank");
      }
    } else {
      window.open(item.downloadUrl, "_blank");
    }
  };

  const closePreview = () => {
    setPreviewId(null);
    setPreviewType(null);
    setPreviewContent("");
  };

  if (allItems.length === 0) {
    return perTurn ? null : (
      <section className={`${s.card} ${s.deliverablesCard}`} aria-label={title}>
        <header className={s.cardHead}>
          <Icon name="file" size={16} />
          <h4>{title}</h4>
        </header>
        <p className={s.cardNote}>No deliverables yet. Files created by the agent will appear here.</p>
      </section>
    );
  }

  return (
    <>
      <section className={`${s.card} ${s.deliverablesCard}`} aria-label={title}>
        <header className={s.cardHead}>
          <Icon name="file" size={16} />
          <h4>{title}</h4>
          <Badge tone="neutral">{allItems.length}</Badge>
          {hiddenCount > 0 && !expanded && (
            <button
              type="button"
              className={s.expandBtn}
              onClick={() => setExpanded(true)}
              aria-expanded={expanded}
            >
              Show {hiddenCount} more
              <Icon name="chevron" size={10} />
            </button>
          )}
          {expanded && (
            <button
              type="button"
              className={s.expandBtn}
              onClick={() => setExpanded(false)}
              aria-expanded={expanded}
            >
              Show less
              <Icon name="chevron" size={10} className={s.chevOpen} />
            </button>
          )}
        </header>

        <ul className={s.fileList}>
          {visibleItems.map((item, i) => (
            <li key={item.id} className={s.fileItem}>
              <div className={s.fileMain} onClick={() => handlePreview(item)}>
                <span className={s.fileIcon}>
                  <Icon name={isImage(item.name, item.type) ? "file" : isText(item.name, item.type) ? "file" : "file"} size={14} />
                </span>
                <div className={s.fileInfo}>
                  <span className={s.fileName} title={item.name}>{item.name ?? item.id}</span>
                  <div className={s.fileMeta}>
                    {item.size && <span className={s.fileSize}>{formatSize(item.size)}</span>}
                    {item.created && <time className={s.fileTime}>{new Date(item.created).toLocaleString()}</time>}
                  </div>
                </div>
              </div>
              <div className={s.fileActions}>
                <IconButton
                  label={`Preview ${String(item.name ?? "file")}`}
                  className={s.previewBtn}
                  onClick={(e) => { e.stopPropagation(); handlePreview(item); }}
                >
                  <Icon name="external" size={12} />
                </IconButton>
                <a
                  href={item.downloadUrl}
                  className={s.downloadLink}
                  download
                  aria-label={`Download ${String(item.name ?? "file")}`}
                >
                  <Icon name="download" size={12} />
                </a>
              </div>
            </li>
          ))}
        </ul>

        {hiddenCount > 0 && !expanded && (
          <p className={s.cardNote}>
            And {hiddenCount} more deliverable{hiddenCount === 1 ? "" : "s"}…
          </p>
        )}
      </section>

      {/* Preview Modal */}
      {previewId && (
        <div className={s.previewOverlay} onClick={closePreview} role="dialog" aria-modal="true" aria-label="File preview">
          <div className={s.previewModal} onClick={(e) => e.stopPropagation()}>
            <header className={s.previewHeader}>
              <h4>{allItems.find((i) => i.id === previewId)?.name ?? "Preview"}</h4>
              <IconButton label="Close preview" onClick={closePreview}>
                <Icon name="close" size={16} />
              </IconButton>
            </header>
            <div className={s.previewBody}>
              {previewType === "image" && (
                <img
                  src={previewContent}
                  alt="File preview"
                  className={s.previewImage}
                  onLoad={() => {}}
                  onError={() => {
                    closePreview();
                    const item = allItems.find((i) => i.id === previewId);
                    if (item) window.open(item.downloadUrl, "_blank");
                  }}
                />
              )}
              {previewType === "text" && (
                <pre className={s.previewText}>{previewContent}</pre>
              )}
            </div>
            <footer className={s.previewFooter}>
              <a href={allItems.find((i) => i.id === previewId)?.downloadUrl} className={s.downloadLink} download>
                <Icon name="download" size={14} /> Download
              </a>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}