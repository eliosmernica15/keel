"use client";

import React, { useCallback, useEffect, useState } from "react";
import { bridge, errMessage } from "@/lib/api";
import { Badge, Button, IconButton, SectionTitle, TextField } from "@/components/ui";
import { Icon } from "@/components/icons";
import s from "./PlanPanel.module.css";

interface PlanPanelProps {
  projectId: string;
}

interface PlanItem {
  id: string;
  text: string;
  completed: boolean;
  order: number;
}

export default function PlanPanel({ projectId }: PlanPanelProps) {
  const [items, setItems] = useState<PlanItem[]>([]);
  const [newItemText, setNewItemText] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Load plan from localStorage (per project)
  useEffect(() => {
    try {
      const stored = localStorage.getItem(`keel-code:plan:${projectId}`);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          setItems(parsed.sort((a, b) => a.order - b.order));
        }
      }
    } catch { /* ignore */ }
    setLoading(false);
  }, [projectId]);

  // Save plan to localStorage
  useEffect(() => {
    if (loading) return;
    try {
      localStorage.setItem(`keel-code:plan:${projectId}`, JSON.stringify(items));
    } catch { /* ignore */ }
  }, [items, projectId, loading]);

  const addItem = useCallback(() => {
    const text = newItemText.trim();
    if (!text) return;
    const newItem: PlanItem = {
      id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      text,
      completed: false,
      order: items.length,
    };
    setItems((prev) => [...prev, newItem]);
    setNewItemText("");
  }, [newItemText, items.length]);

  const toggleItem = useCallback((id: string) => {
    setItems((prev) => prev.map((item) =>
      item.id === id ? { ...item, completed: !item.completed } : item
    ));
  }, []);

  const deleteItem = useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const reorderItems = useCallback((fromIndex: number, toIndex: number) => {
    setItems((prev) => {
      const next = [...prev];
      const [removed] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, removed);
      return next.map((item, index) => ({ ...item, order: index }));
    });
  }, []);

  const clearCompleted = useCallback(() => {
    if (!window.confirm("Remove all completed items?")) return;
    setItems((prev) => prev.filter((item) => !item.completed).map((item, index) => ({ ...item, order: index })));
  }, []);

  const completedCount = items.filter((i) => i.completed).length;
  const totalCount = items.length;

  return (
    <div className={s.panel}>
      <div className={s.header}>
        <div>
          <h3>Plan</h3>
          <p className={s.muted}>{completedCount} of {totalCount} completed</p>
        </div>
        {totalCount > 0 && completedCount > 0 && (
          <Button size="sm" variant="ghost" onClick={clearCompleted}>
            <Icon name="trash" size={13} /> Clear completed
          </Button>
        )}
      </div>

      <div className={s.content}>
        {!loading ? (
          <form onSubmit={(e) => { e.preventDefault(); addItem(); }} className={s.addForm}>
            <label htmlFor="plan-new-item" className="sr-only">New plan item</label>
            <input
              id="plan-new-item"
              type="text"
              value={newItemText}
              onChange={(e) => setNewItemText(e.target.value)}
              placeholder="Add a task to your plan…"
              className={s.input}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addItem(); }}}
            />
            <Button size="sm" variant="primary" type="submit" disabled={!newItemText.trim()}>
              <Icon name="plus" size={14} /> Add
            </Button>
          </form>
        ) : (
          <div className={s.loading}>Loading plan…</div>
        )}

        {error && <p className={s.error} role="alert">{error}</p>}

        {items.length === 0 && !loading && (
          <div className={s.emptyState}>
            <Icon name="list" size={24} />
            <h4>No plan items yet</h4>
            <p>Add tasks to track your work. Items persist per project.</p>
          </div>
        )}

        {items.length > 0 && (
          <ul className={s.list} role="list" aria-label="Plan items">
            {items.map((item, index) => (
              <li key={item.id} className={s.listItem}>
                <div className={s.itemContent}>
                  <label className={s.checkboxLabel}>
                    <input
                      type="checkbox"
                      checked={item.completed}
                      onChange={() => toggleItem(item.id)}
                      className={s.checkbox}
                    />
                    <span className={s.checkboxCustom} aria-hidden="true">
                      {item.completed && <Icon name="check" size={12} />}
                    </span>
                    <span className={`${s.itemText} ${item.completed ? s.itemCompleted : ""}`}>{item.text}</span>
                  </label>
                  <div className={s.itemActions}>
                    <IconButton
                      label="Move up"
                      onClick={() => index > 0 && reorderItems(index, index - 1)}
                      disabled={index === 0}
                    >
                      <Icon name="chevron" size={13} style={{ transform: "rotate(-90deg)" }} />
                    </IconButton>
                    <IconButton
                      label="Move down"
                      onClick={() => index < items.length - 1 && reorderItems(index, index + 1)}
                      disabled={index === items.length - 1}
                    >
                      <Icon name="chevron" size={13} style={{ transform: "rotate(90deg)" }} />
                    </IconButton>
                    <IconButton
                      label="Delete"
                      onClick={() => deleteItem(item.id)}
                    >
                      <Icon name="trash" size={13} />
                    </IconButton>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}