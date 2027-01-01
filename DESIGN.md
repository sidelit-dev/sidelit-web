# Design

`sidelit-web` is a pure read-only 3-column workbench for observing local agent conversations, cross-agent collaboration streams, and Swarm boards without ever interfering with running sessions. Surfaces are neutral, the vendors bring the only color, and motion means that something is running. Tokens live in `src/index.css`.

## Surfaces and ink

| Token | Light: porcelain | Dark: obsidian graphite | Role |
| --- | --- | --- | --- |
| `--canvas` | `#f6f6f4` | `#0b0c0f` | Page |
| `--rail` / `--panel` | `#efefec` / `#ffffff` | `#101217` | Sidebar / right rail & conversation |
| `--surface` | `#ffffff` | `#13151c` | Cards |
| `--raised` | `#ffffff` | `#181b24` | Selected card, row, or control |
| `--line` / `--line-strong` | black 10% / 20% | white 6.5% / 13% | Hairlines / control edges, hover |
| `--select` | `#55575d` | white 24% | Edge of the selected card |
| `--ink` / `--ink-2` / `--ink-3` / `--ink-4` | `#1a1b1e` `#46484d` `#62646a` `#696b71` | `#eceef1` `#bcc0c8` `#9297a1` `#858a94` | Primary / secondary / quiet / receding |

Every ink and state color reaches 4.5:1 on all of these surfaces. Dark (`obsidian graphite`, `<html data-theme="dark">`) is the default surface theme so first paint never flashes light, with Light (`porcelain`) and System modes available in the sidebar and Settings. Vendor hues are the vendors' own: they reach 3:1 on cards, so they never carry text or stand alone. A `.card` is a hairline plus, in the dark, a faint light on its top left edge. Only floating layers (`.floating`, `.follow-pill`, modal, toast) cast a shadow. All pages share these surfaces and the same page title.

## Color budget

- **Vendor hues** (`--claude`, `--codex`, `--agy`) appear only on marks, wide-fallback tracks, usage chart bars, and the sidebar's agent dots, where they are desaturated.
- **State colors** mark exceptions only: `--warn` amber for stopped or stalled notices, `--bad` red for failed runs. A live run is ink that moves.
- **Done is silent**, but stays readable to screen readers.
- Everything else, including selection, focus, links, effort, and primary buttons, is ink.

## Marks

- Vendor marks are the official ones, bare, at 14–17px. Antigravity's gradients are named per instance, so that no copy depends on another.
- **Effort dial**: a 240° arc turned to 25, 50, 75, or 100% for `low`, `medium`, `high`, `xhigh`. `max`, `ultra`, and `persistent` close the circle around a core. The level is always named. Unknown efforts show nothing.
- Runs inside WSL carry a `WSL` pill that names the distro on hover.

## Type and measures

One system sans with tabular numerals; mono for code, IDs, paths, models, efforts, `#seq` indices, and amounts. Text is 11–15px, page titles up to 30px. Durations read `12m 12s`. Dollars always show their cents, with `$` and cents held back.

## Three-column workbench

- **Left sidebar** (200–360px, 248px default): strictly top-level unarchived main conversations grouped by project, with a 4-pill vendor filter (`All`, `Claude`, `Codex`, `Antigravity`). Descendant workers and helpers roll up into their top ancestor and never leak into the sidebar.
- **Center stage** (`flex-1`, minimum 380px):
  - Every session with a native or coordinator root shares one unified layout: a centered `820px` conversation stage framed by a full-width `48px` topbar (identity, branch chip, compact total `$` telemetry popover, and a rail trigger whenever a default rail exists and is `< 1280px` or collapsed) and a full-width `38px` `SessionFacts` footer. Standalone sessions and sessions with only built-in subagents stay rail-free until a collaborator appears or a `conversation://` link opens a subagent thread on demand, avoiding any stage remount.
  - **Inline live sub-session cards (`SubSessionCard`)**: when a coordinator turn references a cross-agent collaboration child (`<agent>-<8hex>` or `conversation://<selfKey>`), inline code mentions become interactive pills and a single-border status card sits directly on `--canvas` beneath the earliest turn that mentions it (deduplicated across turns, excluding built-in vendor subagents, and never nested inside another `.card`). While running, it shows a breathing `.led`, `.shimmer` label, live tabular elapsed duration, step count, and accumulated `<Usd />` cost once usage is reported (collapsed cards stay fed by the 3s session poll; expanded live cards poll every 3s while the tab is visible). Expanding reveals a fixed `300px` internal-scroll viewport (auto-following at the bottom while live, opening at the top once finished) with a pinned meta/copy bar and a live activity footer (traveling 1px specular hairline + 3-dot ink cadence), while the sibling `↗` button opens the full thread in the Right Collaboration Rail.
  - Unowned sessions without a native root fall back to the wide `LedgerRound` stream (with proportional horizontal `Track` bars) and the `Inspector` dock.
- **Right collaboration rail** (340–720px, 412px default, docked from **1280px**):
  - One `<dialog>` serves both docked rail and expanded modal (`820px` for threads/stream, `860px` two-column `268px | 1fr` split for Swarm Board): docked-to-modal transitions preserve thread & stream scroll positions (Swarm Board switches between its compact 1-column strip and the 2-column `860px` ledger). Below `1280px`, the rail opens as a modal on demand.
  - A unified 48px header switches between `Collaboration` and `Swarm Board` (when both exist), offers live (`●`) and attention (`⚠`) filter pills, and turns into a `‹ Back` breadcrumb when drilling into a worker or helper thread in place. `Collaboration` (`rounds`) displays cross-agent CLI delegations only, while built-in vendor subagents (`subagents`) stay out of the stream (still counted in totals and drillable from `Swarm Board` or `conversation://` links).
  - **Compact rail cards** omit horizontal `.track` bars, never nest `.card` inside `.card`, and use a 3-line hierarchy: identity + cost, task + live/exception/quiet status (silent when done), and model + effort + steps + duration. Depth-2+ helpers indent on a 1px solid connector; earlier turns of a resumed worker indent on a 1px dashed connector.

## Read-only Swarm board

- Editorial `#seq` ledger (`32px` right-aligned mono index, consecutive same-author posts grouped under one header) with no input composer or chat bubbles.
- Collapsible Goal strip (promoted to a fixed `268px` left column with Threads and Members in the `860px` modal).
- Member chips show a breathing `.led` only when their matched `Session` is actively running, never from stale `members.json` phases alone.
- `@member` mentions drill into matched worker threads; `#seq` reference chips smooth-scroll to that post and flash `.arrive`; `[done]` and `[stall]` render as restrained inline badges.

## Smart conversation scroll

- Threads open at the latest bottom turn (`Opening → Following`) unless an earlier historical turn was explicitly selected.
- While in `Following`, a `ResizeObserver` keeps new streaming steps pinned to the bottom. Scrolling up (`> 24px`) or toggling a disclosure immediately enters `Reading` without fighting the user.
- A `30px` floating pill (`.follow-pill`) sits outside `.chat-scroll` (unaffected by scroll-edge masks) while in `Reading` to report live progress (`Working {time} · {n} new steps ↓`), completion (`Latest reply ready ↓`), or quick return (`↓ Jump to bottom`).
- Internal `sidecar://swarm/...` links render as interactive board chips; `conversation://<selfKey>` links drill directly into the referenced session; system wakeups render as quiet single-line bordered chips.

## Side panes

The sidebar is 200–360px (248px by default), the right collaboration rail 340–720px (412px), and the no-root fallback inspector 340–1400px (520px). All are dragged by a 6px grip on a 1px line, reset by a double click, and remembered in the browser. The center stage always keeps at least 380px.

## Motion

- Motion means running: breathing status dots, shimmer highlights crossing live step text, and sweeping tracks in the wide fallback stream. Finished rows and quiet open turns are still.
- Dots, tracks, and skeletons animate only `transform` and `opacity`; shimmer repaints only its own line.
- Feedback takes 140–260ms on `--ease`. The modal enters from 98.5% scale over a slight blur.
- Reduced motion keeps the colors and drops the movement.
