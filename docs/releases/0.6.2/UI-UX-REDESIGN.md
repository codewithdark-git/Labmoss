# Labmoss 0.6.2: UI/UX redesign plan and design rules

> Main focus of 0.6.2: redesign the whole app so it looks and works like an autonomous agent product, not a chat window.
> Status: plan. Local document; not committed. Written 2026-12-28.

## 1. Direction

The best agent products in late 2026 (Claude Code desktop, Claude Cowork, OpenAI Codex app, Cursor 3, Devin, Linear agents, Warp, Raycast) don't look like chat windows. They look like control rooms for work that keeps going while you're away. They have four things in common:

1. **Status is always visible.** Every agent or run shows one honest state: working, needs you, blocked, failed, done, or stale.
2. **Progress is a step timeline**, with repeated steps folded together, not a wall of text.
3. **Outputs live in a rail beside the chat** (plan, changes, metrics, files), not inside the messages.
4. **Everything can be driven from the keyboard** (Ctrl+K palette, shortcuts on every action).

Labmoss runs experiments on this PC and on Kaggle GPUs, often for hours. So the redesign is built around **attention**: what is running, what needs me, what finished while I was away.

## 2. Design rules (the "terms and conditions" every screen must meet)

A screen or component is done only when it meets every rule below. Reviewers reject a change that breaks one.

### 2.1 Agent and run states
- **R1.** Every agent, sub-agent, run and turn uses the same six states, each with a fixed name, icon and colour: `pending`, `active`, `needs you` (awaiting input), `error`, `done`, `stale`. An unknown state is shown as unknown, never as green or done.
- **R2.** A state is never shown by colour alone. It always has a word or icon too.
- **R3.** Sidebar rows (chats, runs, projects) show the state dot and an attention badge when the item needs the user.
- **R4.** Waiting is honest: a run in a GPU queue says "Waiting for a Kaggle GPU (n min)", never "Running".

### 2.2 Transcript and agent work
- **R5.** Agent work is shown as a step timeline (the chatcn research-progress / Trace style): present tense while running ("Searching papers"), past tense with the result when done ("Searched papers · 7 found"). Repeated steps fold into one counted row.
- **R6.** Each sub-agent is one collapsible line while it runs; parallel sub-agents can also be shown side by side (agent lanes).
- **R7.** Approvals are cards with the same layout everywhere: what, why, the exact command or file, then Allow once / Allow for this chat / Deny. Approvals of the same kind are grouped into one card. They appear both in the chat and in the Inbox.
- **R8.** The plan is a checklist (pending, in progress, done, cancelled), always replaced as a whole, and pinned where it can be seen.
- **R9.** Search results (papers, web pages, models, datasets) go to the right rail (Sources), never as long lists in the answer.
- **R10.** Long transcripts and logs are virtualized, and stay at the bottom while streaming only if the reader is already at the bottom.

### 2.3 Layout and navigation
- **R11.** A three-pane shell: sidebar (projects, chats, runs) · main (chat or run) · right rail (plan, sources, metrics, files, checkpoints). Panes resize, collapse and remember their size.
- **R12.** The home screen is an **Inbox**: finished runs, approvals waiting, failures, and results since the last visit. Filters: All, Needs me, Errors.
- **R13.** A global **Ctrl+K command palette**: new chat, start or stop a run, jump to a run or project, approve or deny, switch model or permission mode, open Inbox. Every action in the app is reachable from it.
- **R14.** Every action has a keyboard path; focus is always visible; tab order follows the visual order.

### 2.4 Visual language
- **R15.** One primitive layer (Base UI); one icon set (Lucide); one animation library (Motion); one markdown renderer (Streamdown); one chart approach per job (see section 4). No second library for the same job.
- **R16.** Colours, radii, shadows, easing and durations come only from design tokens (Tailwind v4 `@theme`, OKLCH, light and dark). No raw hex values or one-off sizes in components.
- **R17.** Fonts are bundled locally: Geist Sans for the UI, Geist Mono for logs, metrics and code. Numbers in tables use tabular figures.
- **R18.** Quiet colour. Grey for structure and counts; colour only for state and the one primary action on a screen. No gradients, glows or decorative badges ("AI slop").
- **R19.** Buttons: one primary per view, secondary and ghost for the rest, consistent heights (28/32/36 px), press feedback `scale(0.97)`.
- **R20.** Empty, loading and error states are designed for every screen: a short line on what this is, one action, no fake data.

### 2.5 Motion (Emil Kowalski rules)
- **R21.** Animate only `transform` and `opacity` (exceptions: accordion height, short blur). Never `transition: all`.
- **R22.** Ease-out for enter and exit, at most 300 ms for UI (dropdowns 150–250 ms; modals and drawers up to 400 ms). Never ease-in.
- **R23.** Nothing animates on actions done 100+ times a day (palette open, keyboard shortcuts).
- **R24.** Popovers grow from their trigger; nothing starts from `scale(0)`.
- **R25.** `MotionConfig reducedMotion="user"` wraps the app; reduced motion keeps fades and drops movement; shimmers stop.

### 2.6 Accessibility, security and performance
- **R26.** WCAG 2.2 AA contrast in light and dark. Screen readers hear step completions and finished answers through polite live regions, never every token.
- **R27.** Nothing loads from the web at runtime: fonts, WASM, illustrations and icons are bundled. Links from tools or models open only if they are http(s) (`src/lib/safeUrl.ts`).
- **R28.** Model output is never rendered as raw HTML. Widgets from the model are checked before drawing.
- **R29.** A cold start shows the shell in under 1 s; heavy parts (Mermaid, Shiki, KaTeX, charts, editors) load only when first needed.
- **R30.** Every screen works at a window width of 960 px and up; the right rail becomes a drawer below 1200 px.

## 3. Screens to redesign

| Screen | New design | Borrowed from |
| --- | --- | --- |
| Home → **Inbox** | Results, approvals and failures since the last visit; filters; one click to the chat or run | Warp notification mailbox, Devin attention badges |
| Sidebar | Projects › chats and runs with state dots, attention badges, a Done group, pin and archive | Claude Code desktop, Devin |
| Chat | Step timeline, sub-agent lines and lanes, grouped approval cards, pinned plan, permission mode and model in the composer, comment on selected text | Claude Code desktop, Linear agent activity model |
| **Run view** (new) | Timeline of the run: loss and metric curves with checkpoints and agent actions marked on the time axis; logs; GPU use; Stop, Move, Resume | Devin Progress and Computer tabs |
| Right rail | Tabs: Plan · Sources · Metrics · Files · Checkpoints · Datasets | Devin artifacts rail, Perplexity Labs assets |
| Runs and Compare | Data grid with sort, group, pin and metric columns; side-by-side compare | TanStack Table patterns, Linear views |
| AutoResearch | Live goal vs. best result, attempts as lanes, a Cancel while waiting for a run, budget used | Codex app parallel threads |
| Run graph (new) | Agent → sub-agent → tool steps and the experiment pipeline (data → train → eval → export) as a graph | React Flow UI status nodes |
| Command palette (new) | Ctrl+K, with an action panel on every item | Raycast |
| Settings, Skills, Literature | Same tokens and components; forms with validation; empty states | — |

## 4. UI libraries

All open source, offline-friendly, and working with React 19 + TypeScript + Vite + Tailwind v4 in Tauri.

### Keep (already installed)
| Library | Use |
| --- | --- |
| **Base UI** (`@base-ui/react`) | The single primitive layer: dialog, menu, popover, tooltip, tabs, drawer, combobox, toast, toolbar, meter, number field |
| **shadcn/ui** patterns | Copy-paste components on Base UI, kept in `src/components/ui` |
| **chatcn** | Research progress, plan, sub-agent, tool call, background run, confirmation, artifact, eval results; add Agent Lanes, Approval Inbox, Checkpoint, Handoff |
| **Motion** | All animation: `layoutId` for plan steps and lanes, `AnimatePresence` for cards and toasts |
| **Tailwind v4** + tw-animate-css | Tokens in `@theme` (OKLCH), enter/exit CSS for popovers |
| **Tiptap** | Composer (chips for files, runs, datasets; slash commands) and notes; no paid cloud extensions |
| **Streamdown** + Shiki + KaTeX + Mermaid | The one renderer for answers |
| **Zustand** | UI state (layout, panels, drafts, inbox read state) |
| **Sonner** | Short toasts only; at most two visible; anything lasting goes to the Inbox |
| **Lucide** | The one icon set |
| **xterm.js** | Run logs and shell; add `@xterm/addon-webgl` for heavy output |
| **Zod** | Schemas for forms and model widgets |

### Add in 0.6.2
| Library | Use |
| --- | --- |
| **shadcn AI patterns** (Trace, Queue, Checkpoint, Confirmation, Questionnaire, Stack Trace, MessageScroller) | Step timelines, queued prompts and runs, restore points, approvals, agent questions, failure details, transcript scrolling |
| **cmdk** | Ctrl+K command palette |
| **TanStack Virtual** | Long transcripts, logs, run lists, file trees |
| **TanStack Table** | Runs, sweeps, Compare, datasets, GPU queue history |
| **TanStack Query** | Caching and polling of Tauri commands (runs, Kaggle status, quotas), refreshed by Tauri events |
| **React Flow** (`@xyflow/react`) + React Flow UI | Run graph and experiment pipeline |
| **uPlot** | Live loss, metric and GPU curves at 60 fps |
| **CodeMirror 6** | Editing scripts and configs; large read-only logs and diffs |
| **react-hook-form** (+ Zod) | Run, project, setup and settings forms |
| **Geist Sans / Geist Mono** via Fontsource | Bundled fonts |
| **react-resizable-panels** | The three-pane shell with remembered sizes |

### Consider (only if needed)
React Aria Components (tree, drag-and-drop, date picker: Apache-2.0), Recharts (small dashboard charts), visx (heatmaps, parallel coordinates), elkjs (graph layout, EPL-2.0: needs a licence check), dnd-kit (reordering), Rive (one animated "agent presence" mark; must bundle its WASM), Inter (alternative UI font).

### Avoid
| Library | Why |
| --- | --- |
| affectUI | Rejected by the product owner |
| Radix UI (as a second layer) | Move its uses to Base UI, then remove it: two primitive layers double focus, portal and z-index behaviour |
| Ark UI | A third primitive layer |
| Vercel AI SDK Elements | Being deprecated in favour of the shadcn AI patterns; tied to the AI SDK |
| assistant-ui, CopilotKit | Bring their own agent runtime, which would fight Labmoss's |
| Tremor | Brings Radix back; unclear future |
| ECharts | Heavier than needed; uPlot + visx cover Labmoss |
| Vaul | Unmaintained; use the Base UI drawer |
| Monaco | Heavy; its workers are a risk under Tauri's custom protocol |
| Lexical, Jotai, AutoAnimate, Phosphor, dotLottie | Duplicate a library already chosen |

### Clean-up in the same release
- Remove `react-markdown` / `remark-gfm` once every call site uses Streamdown.
- Remove `highlight.js` (Shiki stays).
- Move the remaining Radix uses (including the new Select in `src/components/ui.tsx`) to Base UI.
- Delete or wire the unused chatcn `chatbot` and `coding-agent` blocks.

## 5. Delivery plan for 0.6.2

1. **Foundation:** tokens in `@theme` (OKLCH, light/dark), Geist fonts, state colours and icons, button and field sizes, `MotionConfig`. No visual change in behaviour yet.
2. **Shell:** three-pane layout with resizable panels, new sidebar with state dots and badges, Ctrl+K palette.
3. **Inbox** home screen, wired to notifications (`tauri-plugin-notification`) when the window is in the background.
4. **Chat:** step timeline, sub-agent lines and lanes, grouped approvals, pinned plan, virtualized transcript.
5. **Run view and Runs grid:** uPlot curves with checkpoints, logs, Stop/Move/Resume; TanStack Table; Compare.
6. **AutoResearch and run graph:** lanes for attempts, Cancel while waiting, React Flow graph.
7. **Library clean-up** (section 4) and a design review of every screen against the rules in section 2.

## 6. Done means

- Every screen passes the 30 rules in section 2, checked in light and dark, at 960 px and 1440 px, with the keyboard only, and with reduced motion on.
- `npm run build`, `npm test` and `cargo test` pass; no new console or CSP errors.
- Bundle: the first screen loads no Mermaid, Shiki, KaTeX, chart or editor code.
- Screenshots of each redesigned screen go into the release notes.

## 7. Sources

Research done on 2026-12-28 by a research agent; library versions and product details are as those pages showed them that day and should be rechecked before adoption.

- Claude Code desktop: https://code.claude.com/docs/en/desktop
- Claude Cowork: https://claude.com/docs/cowork/overview
- OpenAI Codex app: https://learn.chatgpt.com/docs/app
- Cursor 3 changelog: https://cursor.com/changelog/3-0
- Devin release notes 2026: https://docs.devin.ai/release-notes/2026
- Linear agent interaction: https://linear.app/developers/agent-interaction
- Warp agent notifications: https://docs.warp.dev/agent-platform/capabilities/agent-notifications/
- Raycast changelog: https://raycast.com/changelog
- shadcn Subagent pattern: https://www.shadcn.io/ui/subagent
- shadcn AI patterns: https://ui.shadcn.com/docs/ai-elements
- shadcn chat components: https://ui.shadcn.com/docs/changelog/2026-06-chat-components
- Base UI releases: https://base-ui.com/react/overview/releases
- Radix releases: https://www.radix-ui.com/primitives/docs/overview/releases
- React Aria: https://react-aria.adobe.com/
- Vercel AI SDK Elements: https://elements.ai-sdk.dev/
- chatcn: https://21st.dev/@aadixc0de/library/chatcn
- React Flow: https://reactflow.dev/whats-new · https://reactflow.dev/ui
- TanStack Virtual / Table / Query: https://tanstack.com/virtual/latest · https://tanstack.com/table/latest · https://tanstack.com/query/latest
- uPlot: https://github.com/leeoniya/uPlot
- cmdk: https://github.com/dip/cmdk
- Vaul: https://github.com/emilkowalski/vaul
- react-resizable-panels: https://github.com/bvaughn/react-resizable-panels
- Motion accessibility: https://motion.dev/docs/react-accessibility
- CodeMirror: https://codemirror.net/
- Monaco: https://github.com/microsoft/monaco-editor
- Streamdown: https://streamdown.ai/
- react-hook-form: https://react-hook-form.com/
- Tailwind theme: https://tailwindcss.com/docs/theme
- Radix Colors: https://www.radix-ui.com/colors
- Lucide: https://lucide.dev/
- Geist: https://vercel.com/font · Fontsource: https://fontsource.org/
- xterm.js releases: https://github.com/xtermjs/xterm.js/releases
- Sonner: https://sonner.emilkowal.ski/
