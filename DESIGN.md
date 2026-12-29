# Design

`sidelit-web` is a calm stream of what a coordinator dispatched, with the agents' conversations one click away. Surfaces are neutral, the vendors bring the only color, and motion means that something is running. Tokens live in `src/index.css`.

## Surfaces and ink

| Token | Light: porcelain | Dark: obsidian graphite | Role |
| --- | --- | --- | --- |
| `--canvas` | `#f6f6f4` | `#0b0c0f` | Page |
| `--rail` / `--panel` | `#efefec` / `#ffffff` | `#101217` | Sidebar / conversation |
| `--surface` | `#ffffff` | `#13151c` | Cards |
| `--raised` | `#ffffff` | `#181b24` | Selected card, row, or control |
| `--line` / `--line-strong` | black 10% / 20% | white 6.5% / 13% | Hairlines / control edges, hover |
| `--select` | `#55575d` | white 24% | Edge of the selected card |
| `--ink` / `--ink-2` / `--ink-3` / `--ink-4` | `#1a1b1e` `#46484d` `#62646a` `#696b71` | `#eceef1` `#bcc0c8` `#9297a1` `#858a94` | Primary / secondary / quiet / receding |

Every ink and state color reaches 4.5:1 on all of these surfaces. Vendor hues are the vendors' own: they reach 3:1 on cards, so they never carry text or stand alone. A `.card` is a hairline plus, in the dark, a faint light on its top left edge. Only floating layers (`.floating`, modal, toast) cast a shadow. All pages share these surfaces and the same page title.

## Color budget

- **Vendor hues** (`--claude`, `--codex`, `--agy`) appear only on marks, tracks, and the sidebar's agent dots, where they are desaturated.
- **State colors** mark exceptions only: `--warn` amber for stopped, `--bad` red for failed. A live run is ink that moves.
- **Done is silent**, but stays readable to screen readers.
- Everything else, including selection, focus, links, effort, and primary buttons, is ink.

## Marks

- Vendor marks are the official ones, bare, at 16–17px. Antigravity's gradients are named per instance, so that no copy depends on another.
- **Effort dial**: a 240° arc turned to 25, 50, 75, or 100% for `low`, `medium`, `high`, `xhigh`. `max`, `ultra`, and `persistent` close the circle around a core. The level is always named. Unknown efforts show nothing.
- Runs inside WSL carry a `WSL` pill that names the distro on hover.

## Type and measures

One system sans with tabular numerals; mono for code, IDs, paths, models, efforts, and the sidebar's amounts. Text is 11–15px, page titles up to 30px. Durations read `12m 12s`. Dollars always show their cents, with `$` and cents held back.

## The stream

- The header holds the coordinator identity and three figures: rounds, API value (opens the usage statement), and what caching saved.
- Every lane is the same grid, so marks, tracks, and amounts align down the page. The stage folds by container query, because both sidebars resize.
- One agent is a single lane, with the title under its model. Parallel and resumed rounds get a quiet heading. A title already shown above recedes to `--ink-4`.
- Consecutive rounds that only continue one session join into one card, tied together by a dashed line.
- **Track**: a 3px bar with a 3px endpoint, as long as the run took relative to the longest lane of its card. A resumed turn starts where the session left off, after a faint bar for the turns before it.

## The conversation

- One `<dialog>` serves both places, so scroll and disclosures survive the move. From 1360px it docks beside the stream; `⤢` raises it into an 820px modal. Below that it is always a modal.
- The thread is the whole session: each prompt in a bubble on the right (cut to about four lines), then the work, then the reply, directly on the surface.
- Work is open while there is nothing else to read, and folds once a reply exists. Adjacent tool calls fold into one line, like `Read 4 files · Searched 2 patterns`; commentary stays between them.
- `↑` `↓` step through rounds, `←` `→` through a round's agents. `Esc` returns the modal to the dock, then closes the dock.

## Side panes

The sidebar is 200–360px (248px by default), the docked conversation 340–1400px (520px). Both are dragged by a 6px grip on a 1px line, reset by a double click, and remembered in the browser. The stream always keeps 380px.

## Motion

- Motion means running: light sweeps along the track, the playhead and status dot breathe, and a highlight crosses the words for what is happening now. Finished rows are still.
- Track, dot, and skeleton animate only `transform` and `opacity`; the text highlight only repaints its own line.
- Feedback takes 140–260ms on `--ease`. The modal enters from 98.5% scale over a slight blur.
- Reduced motion keeps the colors and drops the movement.
