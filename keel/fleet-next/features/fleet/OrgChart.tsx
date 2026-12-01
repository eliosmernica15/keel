"use client";

// Delegation tree built from real transcript row fields (`delegated` /
// `delegated_from`). The bots table has no parent_id / child-id column
// (keel/src/keel/fleet/db.py), so we construct the tree from the flat
// delegation edges the runtime actually writes.

import React, { useMemo, useState } from "react";
import { Badge, Button, EmptyState } from "@/components/ui";
import { Icon } from "@/components/icons";
import { errMessage } from "@/lib/api";
import type { Bot } from "@/lib/types";
import s from "./fleet.module.css";
import { Avatar, ResourceNotice } from "./Bits";
import {
  delegationEdges, fmtDate,
  type BotRowsView, type Resource, type DelegationEdge,
} from "./support";

interface TreeNode {
  bot: Bot;
  children: TreeNode[];
  depth: number;
  isDelegatedFrom?: boolean;
  edge?: DelegationEdge;
}

function buildTree(bots: Bot[], edges: DelegationEdge[]): TreeNode[] {
  const botById = new Map(bots.map((b) => [b.id, b]));
  const childrenMap = new Map<string, DelegationEdge[]>();
  const hasParent = new Set<string>();

  // Build children map from delegation edges (direction: out = parent -> child)
  for (const edge of edges) {
    if (edge.direction === "out" && edge.fromId && edge.toId) {
      if (!childrenMap.has(edge.fromId)) childrenMap.set(edge.fromId, []);
      childrenMap.get(edge.fromId)!.push(edge);
      hasParent.add(edge.toId);
    }
  }

  // Find root nodes (agents that have no parent in the delegation graph)
  const roots = bots.filter(b => !hasParent.has(b.id));

  function buildNode(bot: Bot, depth: number, parentEdge?: DelegationEdge): TreeNode {
    const childEdges = childrenMap.get(bot.id) ?? [];
    const children = childEdges.map(edge => {
      const childBot = botById.get(edge.toId ?? "") ?? { id: edge.toId ?? "", name: edge.toName } as Bot;
      return buildNode(childBot, depth + 1, edge);
    });
    return {
      bot,
      children,
      depth,
      isDelegatedFrom: parentEdge?.direction === "in",
      edge: parentEdge,
    };
  }

  return roots.map(bot => buildNode(bot, 0));
}

function TreeView({ nodes, onOpenBot, botById }: {
  nodes: TreeNode[];
  onOpenBot: (id: string) => void;
  botById: Map<string, Bot>;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set(nodes.map(n => n.bot.id)));

  function renderNode(node: TreeNode, index: number): React.ReactNode {
    const isExpanded = expanded.has(node.bot.id);
    const hasChildren = node.children.length > 0;
    const bot = node.bot;
    const edge = node.edge;

    const toggleButton = hasChildren ? (
      <button
        className={s.treeToggle}
        onClick={(e) => {
          e.stopPropagation();
          setExpanded(prev => {
            const next = new Set(prev);
            if (isExpanded) next.delete(bot.id);
            else next.add(bot.id);
            return next;
          });
        }}
        aria-expanded={isExpanded}
        aria-label={isExpanded ? `Collapse ${bot.name || bot.id}` : `Expand ${bot.name || bot.id}`}
      >
        <Icon name="chevron" size={12} style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(-90deg)" }} />
      </button>
    ) : (
      <span className={s.treeSpacer} />
    );

    return (
      <div key={`${bot.id}-${index}`} className={s.treeNode} style={{ paddingLeft: `${16 + node.depth * 20}px` }}>
        <div className={s.treeNodeContent}>
          {toggleButton}
          {node.isDelegatedFrom && (
            <Badge tone="accent" dot>delegated from</Badge>
          )}
          {edge && edge.direction === "out" && !edge.ok && (
            <Badge tone="danger" dot>delegation failed</Badge>
          )}
          {edge && edge.direction === "out" && edge.ok && (
            <Badge tone="info" dot>delegated</Badge>
          )}
          <Avatar bot={bot} small />
          <span className={s.lineValue} style={{ flex: 1 }}>{bot.name || bot.id}</span>
          {edge?.taskId && <span className={s.itemMeta}>task {edge.taskId}</span>}
          {edge?.ts && <span className={s.itemMeta}>reported {fmtDate(edge.ts)}</span>}
          <button className={s.linkBtn} onClick={() => onOpenBot(bot.id)}>Open</button>
        </div>
        {isExpanded && hasChildren && (
          <div className={s.treeChildren}>
            {node.children.map((child, i) => renderNode(child, i))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={s.tree}>
      {nodes.length === 0 ? (
        <p className={s.hintNote}>No agents to display.</p>
      ) : nodes.map((node, i) => renderNode(node, i))}
    </div>
  );
}

export default function OrgChart({ bots, rowsResource, onOpenBot }: {
  bots: Bot[];
  rowsResource: Resource<BotRowsView[]>;
  onOpenBot: (id: string) => void;
}) {
  const edges = useMemo(
    () => delegationEdges(bots, rowsResource.data ?? []),
    [bots, rowsResource.data],
  );
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const tree = useMemo(() => buildTree(bots, edges), [bots, edges]);

  return (
    <div className={s.stack}>
      <div className={s.panelHead}>
        <div>
          <h3 className={s.panelTitle}>Delegation map</h3>
          <p className={s.panelHint}>Tree built from real transcript row fields (`delegated` / `delegated_from`). No hierarchy table exists in the bridge.</p>
        </div>
        <Button size="sm" variant="secondary" onClick={rowsResource.reload}><Icon name="refresh" size={14} /> Refresh rows</Button>
      </div>

      <div className={s.unavailable} role="status">
        <Icon name="info" size={18} />
        <div className={s.grow}>
          <strong>Organization hierarchy is unavailable from the bridge.</strong>
          <p className={s.hintNote}>
            The bot schema has no <code>parent_id</code> / child-id column and no hierarchy route exists.
            This tree is reconstructed from delegation edges written by the runtime into transcript rows.
          </p>
        </div>
      </div>

      <ResourceNotice resource={rowsResource} emptyTitle="No transcripts reported"
        emptyDescription="The bridge reported no agent transcripts, so no delegation can be derived."
        emptyAction={<Button size="sm" variant="secondary" onClick={rowsResource.reload}>Reload delegation rows</Button>}>
        {() => edges.length === 0 ? (
          <div role="status">
            <EmptyState
              icon={<Icon name="fleet" size={26} />}
              title="No delegation reported by the bridge"
              description="No send_to_bot delegation fields or delegated_from parent fields were found in the reported transcripts."
              action={<Button size="sm" variant="secondary" onClick={rowsResource.reload}>Recheck delegation rows</Button>}
            />
          </div>
        ) : (
          <div className={s.panel}>
            <div className={s.panelHead}>
              <h4 className={s.panelTitle}>Delegation tree</h4>
              <Badge tone="neutral">{edges.length} edges · {tree.length} root(s)</Badge>
            </div>
            <p className={s.hintNote}>Click chevrons to expand/collapse. Nodes with no parent in the delegation graph are roots.</p>
            <TreeView nodes={tree} onOpenBot={onOpenBot} botById={botById} />
          </div>
        )}
      </ResourceNotice>
      {bots.length === 0 && <p className={s.hintNote}>No agents are reported by the bridge.</p>}
      {rowsResource.error !== null && (
        <div className={s.errorText}>Could not refresh transcripts: {errMessage(rowsResource.error)}</div>
      )}
    </div>
  );
}
