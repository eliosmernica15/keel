# Code Surface Redesign Specification

## Overview
Complete redesign of the Code surface in Keel to match the modern Claude Code-like interface with:
- Project/file tree with filter, create/rename/delete (to trash), icons by type
- Real editor with tabs, syntax highlight, search, save, diff view
- Permanent chat panel (right or bottom)
- Right dock: Review (per-hunk accept/reject, commit message draft), Terminal (ConPTY tabs), Context (facts + prompt inspector), Environment (runtimes: Python, Node, Git; LSP status), Plan (checklist)
- Header: project selector, Trusted badge, branch chip, model chip, permission mode, usage meter
- Modes: Plan/Ask/Auto-edit/Trusted

## Architecture

### Layout Structure
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ HEADER: Project Selector | Trusted Badge | Branch Chip | Model Chip | Mode  │
│         Permission Mode | Usage Meter                                             │
├─────────┬───────────────────────────────────────────────────────────┬─────────┤
│         │                                                           │         │
│  FILE   │                      EDITOR AREA                          │ CHAT /  │
│  TREE   │  ┌─────────────────────────────────────────────────────┐  │  RIGHT  │
│         │  │  Tab 1  │  Tab 2  │  Tab 3  │  +  │  Search  │  ✕  │  │  DOCK   │
│         │  ├─────────────────────────────────────────────────────┤  │         │
│         │  │                                                     │  │  ┌─────┐ │
│         │  │           MONACO EDITOR / CODE VIEW                 │  │  │Review│ │
│         │  │                                                     │  │  ├─────┤ │
│         │  │                                                     │  │  │Terminal│ │
│         │  │                                                     │  │  ├─────┤ │
│         │  │                                                     │  │  │Context│ │
│         │  │                                                     │  │  ├─────┤ │
│         │  │                                                     │  │  │Env   │ │
│         │  │                                                     │  │  ├─────┤ │
│         │  │                                                     │  │  │Plan  │ │
│         │  │                                                     │  │  └─────┘ │
│         │  └─────────────────────────────────────────────────────┘  │         │
│         │                                                           │         │
├─────────┴───────────────────────────────────────────────────────────┴─────────┤
│ STATUS BAR: Bridge Status | Surface | Theme | Reduced Motion | Keel Build    │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Component Breakdown

#### 1. Header Component (`CodeHeader.tsx`)
- Project selector dropdown
- Trusted badge (green when trusted, warning when not)
- Branch chip (shows current git branch)
- Model chip (shows active model)
- Permission mode selector (Plan/Ask/Auto-edit/Trusted)
- Usage meter (token usage display)

#### 2. File Tree Component (`FileTree.tsx`)
- Filter input with debounced search
- Icons by file type (using existing icon system + new file-type icons)
- Context menu for create/rename/delete
- Delete to trash (not permanent)
- Drag and drop support
- Keyboard navigation

#### 3. Editor Component (`Editor.tsx`)
- Tabbed interface with:
  - File tabs with dirty indicators
  - Close buttons
  - New tab (+) button
  - Quick open search (Cmd/Ctrl+P)
- Monaco Editor integration for syntax highlighting
- Search within file (Cmd/Ctrl+F)
- Save with confirmation
- Diff view (split view for review)

#### 4. Chat Panel (`ChatPanel.tsx`)
- Permanent panel on right or bottom
- Integrated with Cowork surface
- Message history
- Composer input
- Mode indicator

#### 5. Right Dock (`RightDock.tsx`)
Tabbed interface with 5 tabs:
- **Review**: Per-hunk accept/reject, commit message draft
- **Terminal**: ConPTY tabs (multiple terminals)
- **Context**: Facts + prompt inspector
- **Environment**: Runtimes (Python, Node, Git), LSP status
- **Plan**: Checklist/task list

#### 6. Mode System
- **Plan**: Read-only, shows planned changes
- **Ask**: Requires confirmation for each action
- **Auto-edit**: Automatically applies edits
- **Trusted**: Full autonomous operation

## Data Flow

### Bridge API Extensions Needed
1. `projectTree` - already exists, extend with file type info
2. `readFile` / `writeFile` - already exist
3. `gitStatus` / `gitDiff` / `gitBranch` - for review panel
4. `terminalExec` / `terminalOutput` - already exist, add tab support
5. `environmentInfo` - new endpoint for runtimes/LSP
6. `contextFacts` - new endpoint for prompt inspector
7. `planData` - new endpoint for checklist

### State Management
- Use existing `useApp` context for global UI state
- Local component state for editor tabs, file tree, right dock tabs
- Persist panel widths, active tabs, filter queries to localStorage

## Implementation Phases

### Phase 1: Core Layout & Header
- New `CodeRedesign.tsx` main component
- Header with all required elements
- Three-panel layout (file tree, editor, right dock)
- Responsive behavior (mobile drawers)

### Phase 2: File Tree
- Enhanced TreeView with filter
- Context menu actions (new file, new folder, rename, delete)
- File type icons
- Trash integration

### Phase 3: Editor
- Tab management
- Monaco Editor integration
- Syntax highlighting
- Search/replace
- Diff view

### Phase 4: Right Dock
- 5-tab interface
- Review panel with per-hunk actions
- Terminal with ConPTY tabs
- Context panel
- Environment panel
- Plan panel

### Phase 5: Chat Panel
- Permanent chat integration
- Mode selector
- Composer

### Phase 6: Polish & Integration
- Keyboard shortcuts
- Animations
- Accessibility
- Testing

## File Structure
```
features/code/
├── CodeRedesign.tsx          # Main component (replaces Code.tsx)
├── components/
│   ├── CodeHeader.tsx        # Header with project selector, badges, chips
│   ├── FileTree.tsx          # Enhanced file tree with filter, context menu
│   ├── Editor.tsx            # Tabbed editor with Monaco
│   ├── ChatPanel.tsx         # Permanent chat panel
│   ├── RightDock.tsx         # 5-tab right dock
│   ├── ReviewPanel.tsx       # Review with per-hunk accept/reject
│   ├── TerminalPanel.tsx     # Terminal with ConPTY tabs
│   ├── ContextPanel.tsx      # Facts + prompt inspector
│   ├── EnvironmentPanel.tsx  # Runtimes + LSP status
│   ├── PlanPanel.tsx         # Checklist
│   ├── ModeSelector.tsx      # Plan/Ask/Auto-edit/Trusted
│   ├── FileIcon.tsx          # File type icons
│   └── ContextMenu.tsx       # Reusable context menu
├── hooks/
│   ├── useFileTree.ts        # File tree state & operations
│   ├── useEditorTabs.ts      # Editor tab management
│   ├── useTerminalTabs.ts    # Terminal tab management
│   └── useRightDock.ts       # Right dock state
├── codeRedesign.module.css   # New styles
└── workspace.tsx             # Keep existing shared components
```

## Styling Approach
- Use existing design tokens from `globals.css`
- New component-specific CSS modules
- Leverage CSS variables for theming
- Responsive breakpoints: 1440px, 1100px, 900px
- Reduced motion support

## Accessibility
- ARIA labels on all interactive elements
- Keyboard navigation throughout
- Focus management
- Screen reader announcements
- High contrast support

## Keyboard Shortcuts
- Cmd/Ctrl+P: Quick open
- Cmd/Ctrl+F: Search in file
- Cmd/Ctrl+Shift+F: Search in project
- Cmd/Ctrl+S: Save
- Cmd/Ctrl+W: Close tab
- Cmd/Ctrl+Shift+T: Reopen closed tab
- Cmd/Ctrl+1-9: Switch to tab N
- Cmd/Ctrl+Tab: Next tab
- Cmd/Ctrl+Shift+Tab: Previous tab
- Ctrl+`: Toggle terminal
- Ctrl+B: Toggle file tree
- Ctrl+J: Toggle right dock
- Ctrl+L: Toggle chat panel