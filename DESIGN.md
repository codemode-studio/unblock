# Designing Unblock

Read this before you draw anything that is Unblock's window or shows it: a view in an extension, a feature crate in the app, a screen in the Paper file "Unblock", or an HTML prototype of a screen. It holds the judgment and the decisions already made. Exact measurements live in Paper and token values live in code; this file says where, and what to do when they are silent.

Write rules a screenshot or a short recording can prove. “A thread row is one line” and “Opening its menu keeps the title in place” both pass that test.

## Scope

- **Covered:** the desktop and web app's window, every view an extension draws in it, the Paper screens, and prototypes of them.
- **Not covered:** the phone app, which has its own screens (the tokens, icons and words below still apply to it); the app icon, which has its own projects and script in `assets/app-icons/`; the Cover and Showcase pages in Paper, which are announcements; documents and reports about the project.
- **Each built-in theme pairs light and dark palettes.** Unblock is the default for both appearances. Choosing a theme in System sets both variants. Light and Dark change only their respective theme. Changing the scheme alone preserves both choices. Resolve colors through tokens across the whole window.
- **Omarchy is a theme only on a machine that runs it.** It takes the desktop’s colors, its one font for both faces and its window corners, and follows each switch while the window is open. Background, sidebar and accent are Omarchy’s own. Links take the accent, or Omarchy’s blue when the accent is the color of text. Text and status colors move toward the foreground only until they read at 4.5:1, status colors on their own tint too.

## Who uses it, and for what

A person who works through coding agents, with several threads running at once across projects and machines. They look at the window to answer three questions, in this order: what needs me, what is running, what finished. Then they read one thread closely.

- The sidebar answers the three questions without a click. A state that matters is visible on the row, as an icon.
- The thread is for reading: one column, and nothing beside it unless the user opened it.
- The second user is an agent. Every part of the window is a view an agent can be asked to change, so a part is small, has one job, and is built only from the view contract's nodes and tokens.

## Where the truth lives

| What                                | Where                                                                                                                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token names, fallbacks and types    | `packages/contracts/src/theme.ts`                                                                                                                                                                                    |
| The colors                          | `themes.unblock` in `extensions/themes/src/palettes.ts`, its dark side equal to the Paper file's tokens; `dark.ts` beside it fills in what a theme leaves out                                                        |
| Components and exact measurements   | Paper, Components page                                                                                                                                                                                               |
| Screens                             | Paper pages Setup, Spaces, Threads, Bots, Inbox, Automations, Machines, Extensions, Settings and Project entry points                                                                                                |
| Icons                               | MynaUI (`@mynaui/icons` synced via `scripts/mynaui-icons.ts` into `apps/app/icons/`); brand files in `assets/brands/`; agent files in `assets/providers/`; our own glyphs, for what MynaUI lacks, in `assets/icons/` |
| How views, slots and themes work    | `ARCHITECTURE.md`, Views and Themes                                                                                                                                                                                  |
| Judgment, decisions, what to refuse | this file                                                                                                                                                                                                            |

When two of them disagree:

1. A decision in this file wins over an older artboard. Say which artboard is stale.
2. Paper wins over this file on a measurement.
3. The code's tokens and Paper's tokens must be equal. When they are not, stop and report it; never pick one.

Paper also holds parts the app doesn't draw yet. A rule for one is marked **Paper only**.

When all of them are silent, follow the references in this order: T3 Code for how threads, the composer, pickers, trackers and machines behave; OpenCode's desktop app for the raised component style and the quiet sidebar beside a raised panel; Monocode for the look of pages. Then show options before building, and wait for the pick.

## Foundations

### Color

A view names a token and never a literal color. A token is a string such as `"surface-1"`; Paper's name for it adds a `--color-` prefix (`--color-surface-1`). Most names are opencode-rune's, so a drawing made for its plugins names the same colors here.

The table shows Unblock, the default theme. The other built-in themes are beside it in `palettes.ts`, and `omarchy.ts` makes one from an Omarchy desktop's colors.

| Token                                                                              | Dark                     | Light                    | Use                                                                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `bg-weak`                                                                          | `#0B1018`                | `#F0F5FA`                | The window and the sidebar; the track of a segmented control                                                               |
| `bg-base`                                                                          | `#0B1018`                | `#FBFDFF`                | The raised panel that holds a thread or a page; an input                                                                   |
| `surface-1`                                                                        | `#151B23`                | `#F4F8FD`                | A card, a raised row                                                                                                       |
| `surface-2`                                                                        | `#1A1F27`                | `#E4ECF6`                | The selected segment of a segmented control, a keycap                                                                      |
| `surface-3`                                                                        | `#242932`                | `#CBD8E6`                | A control's track                                                                                                          |
| `surface-4`                                                                        | `#888F9A`                | `#60748A`                | The knob of a switch that is off                                                                                           |
| `surface-hover`                                                                    | `#DBE4F00F`              | `#1424390F`              | A row or control under the pointer; a neutral button's fill                                                                |
| `surface-press`                                                                    | `#DBE4F01A`              | `#1424391A`              | A row or control being pressed                                                                                             |
| `surface-inverse`                                                                  | `#DBE4F0`                | `#142439`                | The primary button's fill                                                                                                  |
| `surface-inverse-hover`                                                            | `#B1BAC5`                | `#445C75`                | The primary button's fill under the pointer                                                                                |
| `surface-floating`                                                                 | `#151B23`                | `#F4F8FD`                | A menu, a popover, a hover card, a dialog                                                                                  |
| `text-strong`                                                                      | `#DBE4F0`                | `#142439`                | Titles, body, the title of the selected row                                                                                |
| `text-weak`                                                                        | `#B1BAC5`                | `#445C75`                | A row’s title at rest, a hint under a setting, an icon at rest                                                             |
| `text-weaker`                                                                      | `#888F9A`                | `#60748A`                | Meta, a section label, a count, an age, a placeholder                                                                      |
| `text-interactive`                                                                 | `#5B9CF2`                | `#1C62B7`                | Accent text and icons: a browse title's phrase, a running task’s dot or elapsed time, an unread dot, a link's access label |
| `text-on-inverse`                                                                  | `#0B1018`                | `#FBFDFF`                | The primary button's label and icon                                                                                        |
| `text-on-accent`                                                                   | `#000000`                | `#FFFFFF`                | Text on an `accent` fill                                                                                                   |
| `icon-weaker`                                                                      | `#888F9A`                | `#60748A`                | The faintest icons                                                                                                         |
| `border-weak`                                                                      | `#DBE4F014`              | `#14243914`              | The rule under a header and between rows of one group                                                                      |
| `border-base`                                                                      | `#DBE4F01C`              | `#1424391C`              | An outline at rest                                                                                                         |
| `border-strong`                                                                    | `#DBE4F033`              | `#14243933`              | An outline that must be seen                                                                                               |
| `border-focus`                                                                     | `#5B9CF2`                | `#1C62B7`                | The keyboard focus ring                                                                                                    |
| `accent`                                                                           | `#5B9CF2`                | `#256AC4`                | Accent fills: a switch that is on, a count badge, the dot on Update                                                        |
| `switch-knob`                                                                      | `#FFFFFF`                | `#FFFFFF`                | The knob of a switch that is on. White, or the ink of an accent too pale for white                                         |
| `status-success`                                                                   | `#9ECE6A`                | `#377221`                | Passed, a route in use                                                                                                     |
| `status-warning`                                                                   | `#FF9E64`                | `#974916`                | Needs you, Full access, Modified, an expired link                                                                          |
| `status-danger`                                                                    | `#FF7A93`                | `#B52D4F`                | Failed, Delete                                                                                                             |
| `status-info`                                                                      | `#5B9CF2`                | `#1C62B7`                | The Steer button’s fill. No status uses it yet; ask before giving it a meaning                                             |
| `status-success-bg`, `-warning-bg`, `-danger-bg`, `-info-bg`                       | the status at 13%        | the status at 13%        | Behind an added or removed line in a diff. A status itself tints its icon and text, never its background                   |
| `avatar-orange`, `-yellow`, `-cyan`, `-green`, `-red`, `-pink`, `-blue`, `-purple` | in `dark.ts`             | in `dark.ts`             | The tile of a project, a bot or a space                                                                                    |
| `avatar-gray`                                                                      | `#5C5C5C`                | `#5C5C5C`                | A gray tile                                                                                                                |
| `avatar-text`                                                                      | `#FFFFFF`                | `#FFFFFF`                | The letter on a tile                                                                                                       |
| `avatar-ring`                                                                      | `#DBE4F01C`              | `#1424391C`              | The half-pixel ring inside a tile's edge                                                                                   |
| `avatar-sheen`, `avatar-shade`                                                     | `#FFFFFF2E`, `#00000026` | `#FFFFFF2E`, `#00000026` | The light at the top and the shade at the bottom of a colored tile                                                         |
| `scrim`                                                                            | `#00000099`              | `#00000099`              | Behind a dialog                                                                                                            |

- **`accent` is a fill, never text.** Accent text and icons are `text-interactive`.
- **More names fall back to one of these**, listed in `themeFallbacks`: `icon-base` is `text-weak`, `text-muted` is `text-weak`, `surface-selected` is `surface-press`, the `markdown-*` names follow the text scale. Use the name that says what the thing is (`icon-base` for an icon at rest), so a theme that sets it reaches your view.
- A theme may leave any token out and holds a dark variant, a light variant or both. A view draws with the resolved theme, which has a value for every token (`themes.resolve`).
- Color carries state or an action and nothing else. The only decorative color is the tile of a project, a bot or a space.
- **A tile's color is chosen, or follows the name.** A project's is the color of the icon its owner chose (`projectIcon`). With none chosen it comes from the name, by the rule T3 Code uses (`projectColor` in `refs/src/t3code/apps/web/src/projectIdentity.ts`), so a project keeps its color when it comes from there. A stored color maps to a token: gray to `avatar-gray`; red and rose to `avatar-red`; orange and amber to `avatar-orange`; yellow and lime to `avatar-yellow`; green and emerald to `avatar-green`; teal, cyan and sky to `avatar-cyan`; blue and indigo to `avatar-blue`; violet and purple to `avatar-purple`; fuchsia and pink to `avatar-pink`. Paper's tiles show chosen colors. A bot and a space follow the same rule.
- `status-warning` on a row means the user must act. Never use it for emphasis.
- Paper holds tokens the contract does not have: `--color-agent-*`, `--color-brand`, the text sizes and weights, the spacing steps and `--container-session`. A view that needs one adds it to the contract and the default theme first. Never write its value into a view.

### Type

Use Geist for interface text and Geist Mono for references, branches, paths, commands and code. Apply the mono face only to the reference itself. Appearance lets users override both families and sizes.

| Role                           | Size / line  | Weight                          | Color                                            |
| ------------------------------ | ------------ | ------------------------------- | ------------------------------------------------ |
| Pairing code                   | 40 / 48 mono | 600                             | `text-strong`                                    |
| Browse title                   | 26 / 32      | 600                             | `text-strong`, one phrase in `text-interactive`  |
| Detail title                   | 19 / 25      | 600                             | `text-strong`                                    |
| Page title, card title         | 14 / 18      | 500                             | `text-strong`                                    |
| Body, thread row               | 14 / 22      | 400                             | `text-strong`; a sidebar row at rest `text-weak` |
| Setting                        | 14 / 20      | 400                             | `text-strong`                                    |
| Code                           | 13 / 21 mono | 400                             | `text-strong`                                    |
| Explanation in a dialog        | 13 / 19      | 400                             | `text-weak`                                      |
| Settings group, its navigation | 13 / 18      | 500, a page that isn’t open 400 | `text-weak`                                      |
| Controls, menus                | 13 / 16      | 400, a button's label 500       | `text-strong`                                    |
| Hint under a setting           | 12 / 17      | 400                             | `text-weak`                                      |
| Section label                  | 12 / 16      | 500                             | `text-weaker`                                    |
| Meta                           | 12 / 16      | 400                             | `text-weaker`                                    |
| References                     | 12 / 16 mono | 400                             | `text-weaker`                                    |
| Count, shortcut in a menu      | 11 / 14      | 400, on a badge 600             | `text-weaker`                                    |

- These are the only sizes, plus the headings of a reply (20 / 28, 17 / 24, 15 / 22 and 14 / 20 at 600) and its table (13 / 20). `label` in `apps/app/views/view.js` names each one, so a view names a style and never writes a size, and every window test checks the frames it draws against this list. Nothing is smaller than 11, except the letter on a tile, which is part of the mark and not text to read: 10 / 12 at 700 on a project tile, 10 / 12 at 600 on a bot avatar.
- Everything is sentence case, section labels included. No all-caps labels.
- A title that does not fit is cut with an ellipsis on one line. It never wraps a row to two lines and never shrinks.
- In a detail view, wrap long paths and URLs within the value column. Allow a break inside a long segment so the end stays readable and the text clears the right padding. Copy returns the original value.

### Space, shape and elevation

- **Space** is a 4px base: 4, 8, 12, 16, 24, 32. Inside a control, a row or a dialog, 2, 6, 10 and 20 fit too.
- **Radius** starts with the current theme’s tokens. The defaults are `xs` 2, `sm` 4, `md` 6, `lg` 8, `xl` 10 and `panel` 12. Read them as you draw so a theme switch updates the open window. Circles and pills use half their height.
  - `panel` 12: a panel, a card (tool, plan, code block, page card), the composer, a message bubble, a menu, a popover, a dialog or a toast.
  - `xl` 10: a card in the sidebar, and nothing else.
  - `lg` 8: a button or icon button at any size, a select, an input, a tab track, a standalone row.
  - `md` 6: a table in a reply, a tooltip, a tile above 16.
  - `sm` 4: a tile at 16 and smaller, a keycap, a badge or chip, inline code in the composer.
- **Concentric corners** have an even inset. Derive the inner radius with `max(0, outer radius − inset)`. In the default theme a menu row uses 12 − 4 = 8 and a tab uses 8 − 3 = 5. A sidebar card’s row uses 10 − 2 = 8. Inside a nested group it uses 8 − 2 = 6. The close button inside a tab uses `sm`, because 5 − 4 = 1 would look square.
- **Elevation** uses a 0.5px edge at 10% opacity in light mode and 13% in dark mode. Controls (`button`, `primary`, `track`, `input`) draw it inside their box, so a control fills its exact height with or without a ring. Other surfaces draw it outside. Dark surfaces also have a top highlight of 0.5px. Keep clipping on inner content so the outer shadow can paint.

  | Shadow                        | Use                                       | Offset / blur | Light | Dark |
  | ----------------------------- | ----------------------------------------- | ------------- | ----- | ---- |
  | `button`, `primary`, `raised` | Buttons, tabs, composer, cards and panels | 1 / 2px       | 5.5%  | 16%  |
  | `input`                       | Text fields                               | Inset 1 / 2px | 4%    | 18%  |
  | `track`, `ring`               | Tracks and edges                          | None          | —     | —    |
  | `floating`                    | Menus, popovers and hover cards           | 3 / 10px      | 9%    | 24%  |
  | `overlay`                     | Dialogs                                   | 8 / 26px      | 13%   | 29%  |

- The ring is a region's edge. Regions are not separated by drawn borders, and the sidebar has no dividers.
- A surface is earned by being a thing the user opens, moves or selects. Don't box a group that spacing and a section label already separate.

### Gaps between controls

Measure horizontally from one click target to the next. Ignore rings, shadows and transparent pixels inside the target. Choose the gap by what the controls do together.

| Gap | Use                                                                                            | Examples                                                                             |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 4px | Actions in a compact toolbar, hover row or dialog footer                                       | Inbox Sort, Filters and Refresh · Snooze and Settle · Cancel and Save                |
| 8px | Independent controls in Settings, standalone page actions and the break between toolbar groups | Space and machine selectors · Account actions and Refresh · Share and Set up machine |

Use `toolbarActions` for each compact group and `toolbarLayout.groupGap` between groups. Native Markdown and preview headers use `view::toolbar_actions` for the same 4px gap. Keep the title 8px from the actions.

Use `settingsControls` for adjacent controls in a settings row. Keep the row’s leading icon and text outside that group. Use the shared dialog actions even inside Settings.

Keep the gap when space runs out. Move actions to a second row before they clip. A button’s icon and label, a segmented track and the sidebar’s leading slot each have their own internal spacing.

### Controls

- **Primary:** fill `surface-inverse`, label and icon `text-on-inverse`, with the `primary` shadow. It is the one creating action of a page ("Share", "Add extension") or of a box ("Create", "Build"). A header has at most one.
- **Destructive:** use ghost buttons with `status-danger` icons and labels, including confirmations. Keep the background transparent and omit the ring at rest. On hover use `surface-hover`. Reset stays neutral, with a plain `icon-base` arrow for inline resets.
- **Neutral:** fill `surface-hover`, label `text-strong`, with the `button` shadow. Everything else that needs to look like a button.
- **Icon button:** a square with no fill at rest and `surface-hover` under the pointer, the icon in `icon-base`.
- Size the whole row together, including icon targets for reset, refresh, remove and dismiss. Use 32px for settings rows and page actions, 28px for toolbars, dialog actions, titlebar buttons, composer triggers and the sidebar footer. Text buttons fit their label. Icon targets are square. A control inside another, such as a tab’s close button, can be smaller.
- A click anywhere inside a field focuses it, including the blank area below the last line of a textarea. Show read-only values as text. Keep an inline link’s target on the link.
- Use the shared tooltip (`withTooltip`) on buttons and identifying icons. On hover or focus, name the action or identify the object, such as the machine behind a project’s machine icon. Use `surface-inverse`, `text-on-inverse` and an arrow. Open above the target by default and flip at the window edge.
- Standalone buttons, selects, and tab tracks share a 32px height, 8px corners and the half-pixel ring. Neutral buttons and selects have 12px horizontal padding. Use the `track` shadow on the dark track and the `raised` shadow on the active tab.
- The active tab is 26px high with 5px corners in the default theme, inset 3px from the track so the dark track shows between their rings. Leave 2px between tab faces and keep their click targets touching. Vertical tabs use a 32px-wide track and 26px square faces. Use the vertical track for the model picker’s provider rail.
- A labelled button that opens a menu ends in a chevron. A split button keeps its most likely action on the face and the rest behind the chevron (“Start thread” offers Current checkout and New worktree).

- **Popovers.** Standard popovers supply 12px of padding on every side, including when the body scrolls. Put space between rows and leave the first and last edges to the popover. Use `popoverFacts` for details separated by rules. Compact menus and flush pickers manage their own insets.

### Empty, waiting and failed states

- Use `emptyState` for an empty page, pane or list, except where a browse page fills it. Show a symbol on a fanned tile, a title and the action that fills it, if one exists. Hide search when there is nothing to search. Menus, pickers and one-line sections use a short label.
- Show what’s missing. In Inbox, offer Browse extensions if there’s no source and Add project if there’s no project. If no source can be read, say why and offer the settings that fix it. If filters hide every result, keep the filters and offer Clear filters. Reserve “All clear” for a caught-up inbox.
- Keep the workspace and controls in place during reads. Retain the last valid values for the same selection and disable unsafe actions until checks pass. Omit spinners and loading text. A refresh must never flash an empty state or replace the current selection with a late reply for another one.
- Show the consequence of a destructive action as soon as its dialog opens. Keep a refusal in that dialog. If the thread is already gone, show a dismissible toast over the conversation. Name the worktree and offer Open folder when its location is known.

### Dialogs

- Center `dialog` over a scrim on `surface-floating`. Use a 14/18 medium title (19/25 in Setup), 13/19 explanations and 20px side padding. Forms have a close button aligned with the content. Group header controls beside it. A large editor can add a navigation rail and a divider below the header.
- Pass the form’s main action as `submit`. The shared 52px footer keeps Cancel and one primary button on the right, 4px apart, below a rule. Only the body scrolls. Leave room for the last field’s ring. Put Back or a separate destructive action in `footerLeft`. Reserve `footer` for exceptional actions such as closing a finished operation. A source picker that acts on selection needs no footer.
- Name the action and object when creating or connecting. Use Save for edits, Done or Close for dismissal, and Delete for permanent loss. Distinguish stopping work from closing the window. For a pending write, keep labels and positions stable and disable conflicting actions and dismissal. A disabled primary loses its inverse fill.
- Use `confirmDialog` for decisions, including those opened from a menu or the command palette. State the consequence, focus Cancel and omit the redundant close icon. Use a red ghost action for destructive decisions and a primary action for positive ones. Never bind implicit submission to a confirmation. Keep inline editing controls compact when the surrounding content is needed to review a change.
- Cmd/Ctrl+Enter submits an enabled form. Keep plain Enter local to the field and preserve newlines in editors. Require a deliberate click for pairing links opened from outside the app.

### Settings

- The Settings container owns the 36px side insets and the 36px below the last item at the end of the scroll. Keep the first and last rows’ rings visible on every page.
- The space and machine selectors in the header affect the current Settings page. Stay on that page and leave the workspace alone. “All spaces” edits shared values. With a single space, leave out the space selector: every page and the composer edit one set of values. “All machines” shows “Mixed” when values differ and lets the user inspect each machine’s value.
- When saving or resetting a value on all machines, keep the selection visible and the row steady as replies arrive. Show “Mixed” if the saved values differ.
- Show the reset arrow only when the selected scope has an override to clear. Reset restores inheritance and removes the arrow. An explicit choice of None can override an inherited fallback.
- On a two-line row, align the avatar or logo with the first line. Keep the trailing action centered on the row.
- Separate settings groups with the muted section labels used in Threads. Use 13/18 at weight 500 in `text-weak` for these labels. Leave 12px more above a label than below it, so it reads with the group it names.
- Prefer one overview for settings that fit together. A project's page has three tabs: Overview, Folders and checkouts, and Scripts. Put Add checkout and Add script beside their section labels.
- Keep single settings editable in place. Open a self-contained form with Save and Cancel in a dialog over the current page. On a project's page, use a 14/18 medium breadcrumb with a muted parent, a slash and the current project. The parent takes you back, with no back button beside it.
- Stack each script’s command below its name. Align the icon with the name and center the shortcut at the right. Add script and Edit script use a 536px dialog with a full-width command field.
- Use the same recorder wherever people assign keyboard shortcuts. Show only the keycaps for an assigned shortcut and “Set shortcut” for an empty one. Activating either replaces it in place with a recording dot, “Record key” and an Esc keycap. Esc cancels and Backspace clears the binding. A command with several shortcuts shows each as its own keycap group, 12px apart, and the recorder sets or clears them all.
- Use Components › Pages › Settings controls. Selects and dropdowns share the neutral button's fill, padding and ring. Text-only tabs and segmented controls share its height, radius and outer ring. Keep the dark track and raised selection.

## The window

- The sidebar on `bg-weak` starts 280 wide beside one raised panel on `bg-base` with radius 12. A right panel, when open, is a second raised panel.
- The sidebar's titlebar and a page's header are both 48 high and sit on one line.
- A thread's column is at most 744 wide. A browse page's content is at most 980 wide, centered, 36 from the top. A list and detail page starts with a 440 list on the left. Drag the sidebar, Inbox split or right panel to its minimum width and keep the actions reachable.
- Only animate the part that changed. Switching pages keeps the bot avatars still. Collapsing the sidebar keeps the header actions visible and the right panel’s ring intact throughout the move.

### Right panel

- The right panel holds surfaces: Browser, Terminal, Files, Review, Pull request, Linked items, Gallery, Device, Subagents and Side chat. **Paper only:** Computer. Code changes are read there, never as a card in the thread.
- Let a preview or player fill the pane. Keep it on the panel background and align the first toolbar target with the tabs above. Play supported media in place.
- Panel tabs keep their width and scroll horizontally with a wheel or trackpad. Fade the clipped edges and hide the scrollbar. Keep the new tab, expand and collapse buttons fixed. Reveal the active tab and its close button on selection, rename and resize.
- Disable Pull request and Linked items along with their shortcuts when the thread has no corresponding link. Keep the list tab open when a detail opens. Reuse an open tab for the same URL. Different repositories can have the same issue or pull request number.
- A side chat is the thread's own conversation and composer in a tab, titled as the chat is. A tab that isn't open shows its chat's status in place of its icon. It never appears in the sidebar: its thread's details list it, newest first. “Ask in side chat” floats beside “Cite” over a passage selected in a reply, 6px above it. “Quote in thread” puts an answer in the thread's composer as a “From side chat” row of the dock.
- The Subagents tab lists every subagent of the thread, those at work first. Opening one shows its own thread and composer in the same tab, under a 40px line with a way back, its agent's logo, its name, its status, Stop while it works and “Open in main view”. Those a subagent started follow it, indented 28px a level for up to three levels. A row at work swaps its status for Stop under the pointer. One the provider runs itself takes no messages, so a bar in the composer's place shows its model and “Runs on its own”, with “Open parent” in the main view. Files and diffs opened from a subagent with its own worktree show that worktree.
- Issue and pull request headers are one bar everywhere, Inbox included: the reference, its state, one primary action and the trailing ellipsis menu, even at the minimum panel width. The primary action is Start thread on an issue, and Merge or Ready for review on a pull request, with the merge method behind its chevron. Put composer actions, tracker links, copy shortcuts and what the page around it adds in that menu.

## Sidebar

Copy the artboard "Sidebar · one line" on the Components page, then mark the open thread, bot or page as selected. Every screen shows the same sidebar.

- **Titlebar:** traffic lights, the sidebar toggle, then Search and New thread on the right. Both are 28px icon buttons with no fill at rest. New thread uses the square-and-pen icon.
- With the sidebar hidden, its toggle shows at the left of the page header, after the traffic lights.
- **Navigation:** Inbox and Automations, each 30 high and 4 apart, with a count badge when it has one. The pages extensions add follow in the same rows, by title. Hovering any sidebar row brightens its text and monochrome icon to `text-strong`. Hovering a navigation row reveals its shortcut keycaps on the right (replacing any unread count badge); thread rows and the sidebar footer never show shortcut keycaps.
- **Bots:** rows when expanded (a 22 avatar, the name, a status icon), a stack of avatars when collapsed. Always visible. Collapsing flies each avatar from its row into the stack while the names fade and the block closes; expanding flies them back.
- **Sections:** Drafts, Pinned, Active, Working, Snoozed, Settled, in that order, each with a count. Snoozed (moon) and Settled (check in a circle) sit at the bottom, collapsed to one line each. A thread moving into a section never opens it. A collapsed section still lists the open thread.
- **Drafts** lists new threads that were never sent, newest first, in both groupings: the project tile, the start of the text and the square-and-pen icon in `status-warning`, which becomes a × that discards the draft under the pointer. Discarding offers Undo for 8 seconds. The open draft's row keeps the text it had on arrival, so typing never moves the list, and an empty draft has no row. New thread opens the empty draft or starts another. Changing a draft's project keeps its text. A thread with an unsent follow-up shows the same icon.
- **Edges.** Three vertical lines run down each side of the sidebar. Shapes and text start or end on an edge, and icons center on a line, whatever the size of the box around them:
  - The **outer edge**, 10 in from the sidebar's side. Rows' hover shapes, cards, the selected row and the titlebar's last button end on it.
  - The **inner edge**, 8 in from the outer one. Section labels, project tiles, bot avatars and the space tile start on it. Counts, ages and other trailing text end on it, inside a card or out of one.
  - The **icon lines**, 19 in from the outer edge on the left and 14 on the right. The sidebar toggle, navigation icons and tiles center on the left one, except on macOS, where the toggle follows the traffic lights. New thread, a section’s "+", a status icon that ends a row and Update center on the right one. Search and Developer tools share the next line, 32 further in.
  - The artboard "Sidebar · one line" and the Threads screens still show the older insets; they are stale there.
- **Containers.** The sidebar is built from four parts, and each one owns its height, padding, radius and slots, so a screen composes them and never sets a padding or an offset of its own: the titlebar (48 high), the row (32, or 30 for navigation, with 8 of padding on each side), the section header (26, the label on the inner edge and its chevron right after it, so the right side holds only a count or a "+"), and the card (padding 2, radius 10, its rows padded so their content stays on the inner edge).
- **Gaps.** Rows, cards and headers in a section are 2 apart, and under Projects 4 apart, whatever their kind. A closed project keeps the place and shape of an open one's header row; only the card around it goes.
- **Every row leads with a 22-wide slot**, then a gap of 8 that matches the row’s left padding, so titles share one line down the sidebar. Project tiles, bot avatars and the space tile fill the slot. A 16 navigation icon, a 14 agent icon and the Snoozed and Settled icons sit centered in it.
- **How threads are grouped is a setting:** by status or by project.
- **Grouped by status** uses one 32px row per thread. Show the 22px project tile and the title on the left. On the right, show the needs-you icon, the run's elapsed time or the thread's age. A thread that waits on background work stays in Working with a dashed circle and how long it has waited, both in `text-weaker`. Repeat the project tile on every row.
- **Grouped by project,** the list sits under a "Projects" label with a "+" that adds a project. Each project is a row, 32 high: its tile at 22, its name with a chevron beside it once it has threads, then at the right its most urgent status and how many threads it has. A project on another machine adds that machine's name after its own in `text-weaker`, and the machine icon at the right. Grouped by status, a thread on another machine shows that icon before its age and names the machine in a tooltip. Under the pointer the right side becomes "⋯", which stays, pressed, while its menu is open. An open project is a faintly filled card holding its row and its threads, each thread leading with the agent's icon. Several projects can be open, and there is no Working section.
- A project's "⋯" holds New thread, Copy path and Pin project. Pinned projects lead the list.
- A group header does the same: under the pointer its status, age and count become "⋯", whose menu holds New thread in group, Pin group, Snooze group (Wake group once all of it sleeps), Settle group, Rename group and Ungroup threads.
- **A project's tile** shows the first of these the project has: the icon its owner picked in the icon picker (a monogram or an icon on a color, or an emoji with no fill at three quarters of the tile), the icon discovered in its repository, a monogram of its name. A tile shows one glyph: the first of the monogram, whether picked or from the name. The tile has radius 6 and a half-pixel inner ring in `avatar-ring`. A colored tile carries a gradient over its color, from `avatar-sheen` at the top to `avatar-shade` at the bottom, and its glyph is in `avatar-text`: the letter, or a picked icon at 60% of the tile. A discovered image fills the tile and is drawn as it is.
- **Space tiles** use the same rounded square, gradient, glyph and inner ring as project tiles. Keep the same identity in Settings, the switcher and the sidebar. Both kinds of tile use radius 4 at 16 and smaller.
- **Bot avatars** fill the 22-pixel slot directly, without a circle or working ring. Keep the character and color when switching between Dither and Soft matte. The eyes move with activity and stay still under reduced motion. Keep the trailing status icon and the row highlight for selection. A bot created without a character gets one from its name. Older bots without a character keep their round initial.
- **Needs you is an icon on the row.** It is never its own section.
- **A thread group** is a faintly filled card with a header (stack icon, name, chevron, most urgent status, count) above one-line rows. Collapsed, it shows only the header. A thread stays in its group while it works. Keep the hover and selection fills 2 pixels inside the card, including below the last row. Inside an open project, an open group uses `surface-1` with a `border-weak` hairline at the project's row edges. The nested card has radius 8 and its rows use radius 6 and 6 pixels of horizontal padding to keep the project's columns aligned. A closed group inside a project is a plain row.
- **Hovering a thread row** opens a floating card with title, repository, machine, branch, worktree, model, then linked pull requests. Keep the title and leading icon in place when actions replace metadata. Opening the menu keeps the trigger highlighted. Clicking it again closes the menu without flashing it open.
- **Footer.** Show only the current space’s 22-pixel tile and the chevron on the left. Show its name on hover. List all spaces in the menu, mark the current one and show attention dots beside spaces that need you. Usage follows the switcher. Update sits at the far right, a 28 circle on `surface-hover`, and shows only when there is something to update, a check runs or one failed. Its ring fills with the download. Hovering it opens a 360-wide card of release notes and pressing it asks in a dialog with the same notes. While machines update, a capsule takes the room left in the footer and counts down to this one’s restart, with Later beside it. When enabled, Developer tools sits 4px to its left. On a test kernel the code icon uses `status-warning`. Settings, Extensions and Machines live in the spaces menu. When a setup sync waits for the user, Machines shows how many choices wait and the space tile carries the attention dot.

## Menus

- The command palette opens with actions for the current context, each with its icon, then recent threads and more actions. Keep Navigate, Select and Close visible below the scrolling results. In a submenu, Backspace in an empty search and Esc go back.
- Dropdowns and submenus have 4px of outer padding. Give each row 6px of horizontal padding so content sits 10px from the menu edge. Search fields and headings in a menu share that edge. In the model picker, measure from the divider beside the provider rail.
- A menu is grouped by what its items act on, with a divider between groups: finding in the thread; its attention (pin, unread, snooze, settle); its name and place; where it goes (another machine, copy); delete last, in `status-danger`.
- Every item leads with its 15 icon in a slot as wide as the menu’s widest one (16, or 18 beside space tiles), so titles share one line, and a label names the thing it acts on: "Pin thread", "Rename thread". Delete is just "Delete". A submenu of times or choices has no icons.
- No label ends with "…". An item that opens a submenu ends with a chevron; a shortcut sits at the right in mono.
- A submenu opens to the right of its item on click, Right or a brief hover. The item stays highlighted as the pointer moves diagonally into the submenu. Left or Escape closes just the submenu and returns focus to its item.
- A snooze time shows when it wakes at the right.
- A group's menu snoozes and wakes all its threads at once, and can't snooze while one of them waits on you.
- Delete asks first, in place of the menu, naming the thread and what goes with it; Cancel and Delete are its only actions.
- **Paper only:** Move to project is a submenu of the projects, the current one checked.
- Continue on another machine replaces the menu like Delete: the linked machines, one that can't take the thread greyed with the reason under its name, what moving sends, and Cancel and Move to <machine>. A moved thread's composer becomes one line naming where it continues.
- Mark a menu or dropdown selection once, with a check on the right in `text-interactive`. Omit “Current” buttons and leading dots. A recommendation is separate. In Effort, “Default” stays beside the provider’s recommendation when the check moves.
- Closing a composer's menu, by a choice or Escape, puts focus back in its field, so typing goes on.

## Thread

- Keep app errors out of the conversation. Put file validation and send failures in the island, catalog failures inside the model picker and retries next to the affected control. Preserve the draft and valid files.
- **Header:** the project's tile and name, a slash, the title, and "⋯" for the thread's options right after it. A subagent's thread puts its parent before the title, which leads back to it, and the sidebar keeps the parent's row selected. At the right, in one `toolbarActions` group (4px gaps, 6px horizontal insets): the context usage meter, the ghosted files-changed button (`<icon> XX | +XX −XX`, 28px, opening the Diff panel), the thread-details icon, and the right-panel toggle. Details open in a popover from the header: the machine, with one button on its right, the icon of the app used last and a chevron, that opens the checkout in any installed app; the checkout, its branch, pull request, changes and scripts; then side chats and the first five subagents. What is left of the agent's limits and how full the context is stay below a rule while the rest scrolls. Show only limits that apply to the thread's model, and leave out a row with nothing to report. The header never repeats the thread's machine.
- The composer has a compact model picker with the agent’s icon, an access picker and one 28×28 rounded-square action with `radius.lg` and the primary shadow. Keep 12px between the model text and that action. No Build or Plan modes and no microphone.
- Attachments sit above the text as 64px tiles that wrap: an image fills its tile, any other file shows its icon and name. Two or more images in a sent message fill equal tiles too. The whole tile opens an image full size. A video, recording, PDF, page, 3D model or text file opens over the thread as the gallery shows it, from its tile, its row in a sent message or the agent’s link to it.
- The composer formats Markdown as it is typed and sends what was typed. A list marker shows as a bullet, a task as its box and a quote as a bar. The marks of headings, emphasis, code and links show only while the caret is in them. ⇧Return continues a list or a quote, and ends it on an empty line.
- Send becomes a red Stop with a white square during a run. Typing a nonblank follow-up shows a blue Steer with a bent arrow. Holding Ctrl on Linux or ⌘ on macOS previews Queue with a list-plus icon. Clicking and pressing Enter use the same action. A blank Enter does nothing. With messages queued, Ctrl or ⌘ Return in an empty composer sends the next one now.
- **Queued messages** wait at the end of the conversation, in the order they will run. Each is the bubble it will become, with a dashed `icon-weaker` edge, no fill and its text at 70% until it is sent. Under it: “Send now”, with the shortcut on the next one, Edit and Remove; the time and the move arrows show on hover or focus. Past three, two show, then “Show all {n} queued”. Edit turns the bubble into its field, and Return saves.
- Each file of a message uploads by itself. One that fails keeps its tile, with a reload button in `status-danger` in place of its icon and the reason in the island, and the message waits until it is retried or removed. A pasted image is named for when it was pasted.
- Right-click on a link offers Open in Unblock, Open in default browser and Copy link, and on a file’s link Copy path. macOS draws these menus and those of selected text and text fields itself. Elsewhere they are the app’s own menu, at the pointer.
- `@` in the composer names files, folders and threads, `#` issues and pull requests, `$` skills, and `/` at the start commands and skills. The menu opens at the caret and leaves the keyboard in the field: 380px wide, 32px rows, a heading for each group, the name first and where it is after it at the right. Arrows move, Return or Tab takes, Escape closes. With nothing to choose, Return sends.
- What is taken stands in the text, there and in the sent message, as its icon and name in `text-interactive`, with no fill and no underline. Pressing it opens it. A file has the icon of its type here and in the Files panel; everything else keeps one line icon for its kind.
- **The island** is one pill centered 10px over the composer that says what the thread is doing or needs, and changes shape with it. It never stacks: the most urgent state takes it, and the rest wait behind it.
  - From most to least urgent: an approval or a question; errors (send recovery, run failed, thread, queue, command, attachment); warnings (queue paused, usage limit, “Waiting on you”); then rewind, work, background work and “Done”, which leaves after 2.4 seconds.
  - A pill is 36px: a 15px icon, the message at weight 500 in `text-strong`, then the time or detail in `text-weaker`, which truncates first. Only the icon carries the tone. Other waiting errors and warnings show as “{n} more”.
  - It has the composer's glass, `surface-1` at 78% over a 12px blur, with the `floating` shadow. Its corners are one and a half times the panel's, in a pill and a card alike, so nothing pops as it grows.
  - An approval or a question opens by itself into a 520px card, with its buttons in the card and its typed answer in the composer. Anything else stays a pill until it is pressed, then opens to 440px. The pill's line stays at the bottom of the card and folds it again. A card taller than the window scrolls inside, with its buttons in reach.
  - The card lists the waiting states above the one in the pill, least urgent first. Work shows the plan's current step and the running command.
  - Actions are 26px text buttons at the right of the line. The one that resolves the state is filled; the rest are quiet. Only a state the user doesn't have to act on can be dismissed.
  - The thread rides the island up and down. What a new state brings fades in, and what it replaces leaves at once. Another question of the same request is not a new state: its text changes at once while the card's height eases, with the tabs held to the top edge and the buttons to the bottom. Opening a thread shows its island in place, with no entrance. With reduced motion, everything lands at once and the spinner stands still.
  - While the reader is scrolled up, the island is “Scroll to end” with the state's icon before it. It takes no room of its own, so the text being read stays still. Pressing it goes to the end and brings the state back.
  - Commands, subagents and pull request watches that outlive a run show once it ends. One alone is “Waiting” while its agent waits on it, otherwise “Running in the background”, with its time and, for a subagent, its name. More are “{n} running in the background”. The dashed circle means the agent waits on at least one. Stop, or “Stop all”, sits at the right of the line.
  - The card gives each task a 30px row: its icon, name and time, then the composer’s stop square on hover or focus. A row opens in place to its command and the last 8 lines it printed, one at a time; a task alone is always open. The pill's line holds still while rows open, close and leave.
  - The usage limit goes away when the thread moves to another agent.
- “Cite” turns the toolbar over a selected passage into a 320px box for an optional comment, while the passage stays highlighted. Save (Return) puts the citation at the caret, in the text itself: a quote icon, the comment or else the start of the passage, and a pencil, all in the link color with no fill. It moves, copies and deletes as one character, and pressing it opens the box again over it. Send (Ctrl or ⌘ Return) also sends the message. A click outside saves, Escape and Cancel change nothing. In the sent message each citation is a card in the bubble with two lines of the reply, the cited words brighter and marked, and the comment below it. Pressing the card shows the reply.
- “Replying to” belongs to the message being written, so it stays docked to the composer's top edge: a 30px row on `surface-1`, 1px above it and 20px in from each side.
- Once a machine is linked, a new thread names where it runs beside its project and workspace. The menu lists Auto, This machine and each linked machine, each with how busy it is or why it can't take the thread, asked while the draft is written so the menu opens with the answers and never changes height. Attached files keep the thread on this machine.
- While a thread's machine is away, its conversation stays and the island says that machine isn't answering. When this machine's kernel stays away for 5 seconds, a toast says so until it answers.
- The fallback-model notice is not in the island. It is a strip below the composer ("Using {fallback}", "{provider} is out of usage · resets {time}", Use {default}, close) on a new thread while the default's provider is out of usage, and on a live thread that runs on the fallback model meanwhile.
- A resolved approval or question is a work row lined up with thoughts: a 14px icon on the column’s edge, a 6px gap, the outcome verb in `text-weaker` ("Ran", "Declined", "Asked"), then the command or question in `text-weak`. No card, border or "Approved" label. An interrupted run is a divider: hairlines on both sides of "Run interrupted · {reason}" in 12px `text-weaker`. A restart of Unblock is one of its reasons.
- What happens between messages is one row on the same line as thoughts, named for what it is: “Context handoff” with each agent’s icon and model on both sides of an arrow, “Context compacted” with the tokens before and after, a finished background command, each subagent that ended with its agent's logo and how it ended, a fork that opens its original thread, “Retrying” with the attempt. After switching to another agent, “Context handoff pending” sits below the conversation until the next message, then takes its place above it.
- When a run finishes, its thoughts, tool calls (including failed commands and tool calls) and interim messages fold under “Worked for”, and the answer, declined commands, subagents, plans and interactive results stay visible. The answer is the message the agent marked as final, or else its last one. Its actions and time show under it on hover. A note the agent carries on from, even after a background task wakes it, has neither.
- Tool calls between messages are one row that says what they did, such as “Read 2 files and ran 1 command”, or “Running ·” and the current step. It opens to the card of calls. Thoughts, tool groups and resolved approvals share one row: a 14px icon on the column’s edge, a 6px gap, then 13px text.
- A thought is its own row, never inside a tool card: the thought icon and its first line, which opens to the full text.
- Transcript folds open and close at once. The rows below move immediately, so an exit animation would draw over them.
- The island says “Working” with a spinner and the elapsed time, counted from Send for a message sent here, otherwise from the run's start. It says “Starting {agent}” with the agent's logo and its account's color dot, named as in Settings → Providers, or the startup step it reports, until its session is up or its first output arrives. Show that only the first time an account runs in the thread, not each time its process restarts. The conversation keeps the work itself: each finished batch of thoughts and tool calls stays as one line between the progress messages around it, and the current batch shows its latest thought and running tool on one line each. Each opens to its own log. “Worked for” uses the run's timestamps. Follow new output until the reader scrolls up. Resume when they return to the end or send a message.
- A subagent is a 28px row: its agent's logo, its task, then its time and a spinner, a check or how else it ended at the right. Rows in a row sit 2px apart. Resting on one shows its model and the line it last wrote. Pressing it opens its thread in the right panel, where the parent stays in view.
- A message another agent wrote folds to its first line when it is long. Pressing it shows the rest.
- Tool groups start collapsed. Preserve the reader’s choice as updates arrive. Expanded rows fit up to two lines with 10px above and below. Show each linked command once with its approval decision and duration. Keep pending approvals actionable in the island.
- Center the composer in an empty conversation. In New thread, center it together with the project and checkout controls below it. Omit checkout controls for No project. On Send, the composer moves to the bottom and the message flies from the text field to its bubble as one 0.3s motion, unbroken when the kernel's reply arrives. “Working” shows in the same frame. A follow-up flies the same way. A queued message doesn't, and neither does the composer when the selected thread changes. With reduced motion, everything lands at once. Disable repeat submission until the kernel replies.
- The composer's bottom edge stays put while the island above it changes. While the agent waits on an answer, the field says what typing there does, Return sends it, and the draft comes back once it is answered. A typed line grows the composer at once.
- When the selected thread is deleted, open New thread with No project selected. Its unsent text becomes a draft of its own. A disconnect or a thread moving off the current sidebar page must keep the conversation open.
- With several projects, New thread asks which one in the command palette's Projects list, from the button, ⌘N and the palette alike. The current project leads, then the rest in their usual order, with No project after the pinned ones and the next. ⌘1 to ⌘9 pick the projects shown. A pin shows on pinned rows and under the pointer elsewhere, and pinning keeps the rows in place while the list is open. With one project, the draft opens at once.
- **Model picker:** the rail starts with Presets (a bookmark), followed by providers. A preset shows the provider icon, model, effort and mode. ⌘1 to ⌘9 select presets in list order. Cap the catalog at nine model rows (328px with search). Scroll longer lists and reveal the selected model on reopen. The footer shows only the options the model supports. Effort and Speed use equal-width 32px selects with 12px outer padding and a 10px gap. Keep the label on the left and the current value and chevron on the right. Open the menu 6px above its control with the current choice checked and focused. In the composer, keep the provider logo, model name and effort text. Show each active mode as its icon alone, without a separator. Keep mode names in the accessible label and picker. While an agent works, the picker still offers every agent. One picked then stays in the composer and takes the next message once the run ends.
- **Model choices** use the same picker in Setup, Settings, bots and the composer. Show applicable presets, effort and speed on first open. Hiding a model removes it from new choices immediately, including in the preset editor. Keep an existing selection identifiable. Offer to save a preset only if the configuration is new. A new thread starts on the model last picked for a new thread in that project, until the project's or space's default model changes.
- **Providers:** keep the list on the left and the selected provider’s settings on the right. Both panes are 500px high. Scroll extra presets within their list so adding a preset keeps the provider panes and model defaults in place. Show the logo, name, version and plan or sign-in status once in the list. Start the scrolling pane with the Enabled switch, followed by account settings, Runtime and Models. Mask personal account details. Each model has a drag handle and a “Show in picker” switch. Hidden models stay in Settings. Reordering models leaves preset shortcuts unchanged. A model switched on or off moves to its section in one step; rows glide only while one is dragged.
- **Presets** belong directly below the provider split. Reuse the model picker’s rows with a drag handle, shortcut, model, effort, mode and delete button. Dragging a preset changes its shortcut in both places. Keep Add preset in the section header. Show Use shared presets beside it when the space has its own list. Follow Presets with New threads (Default model and Fallback model), then Text generation. Setup uses the same choices after connecting providers.
- **Access picker:** Ask for approval, Accept edits, Approve for me, Full access. Full access is in `status-warning`.
- **Rich content** renders in the thread: images, HTML previews, diagrams, tables, code and diffs.
- **A change to Unblock itself** is asked for in an ordinary thread. Each change its agent records shows as a card after the run that made it: the extension's name, lines added and removed, its state (Live, Failed or Off, as colored text), View code, and Undo and Keep. The change is already live while the user decides. View code opens that change in Changes, so the thread never draws a diff. Keeping it leaves the card without its buttons, and undoing it removes the card. **Paper only:** Before and After of the real part, which waits until an older version of a view can be drawn. There is no "Change with agent" menu anywhere.
- **A bot's chat** is a chat, not a coding transcript: images and pages rendered, no thoughts, tool calls or terminal output. Its column is the composer's 640. Your bubbles are `surface-3` on the right, the bot's `surface-1` on the left, up to 460 and 480 wide, with no border. A message's time and actions show under its bubble on hover, in a row that keeps its space at rest. While the bot works, its 28px avatar and “Thinking”, or “Starting {agent}” the first time, sit 4px above the composer with the highlight sweeping across the text. They move with the composer on Send, go away once the bot answers, return only if it starts more work, and stand in for “Working”. Another bot it messaged shows as a small note, and a thread it started as a card that opens the thread.

## Pages

- **Page header:** 48 high. An icon, the title, then a count or segmented tabs, and at the right at most one primary button. No chevrons and no subtitle.
- **Browse page** (New task, New workflow, and either tab while it has nothing to list, which keeps the page header and its tabs): a browse title with one accent phrase, a describe box with the sparkle and a primary button, then pill category tabs over the templates. Offer only templates whose trigger exists here, and only categories that have one. The describe box starts an ordinary thread whose agent makes the automation. No idea chips, no search or filter row, no subtitle.
- **Card:** radius 12, a 26 icon tile, a card title, a muted description of at most two lines, and a footer row with a rule above it.
- **List row:** a bare 16 icon, a title, a second line, and a status line. The selected row is raised.
- **Detail:** a detail title with its actions at the right, segmented tabs, then labelled groups of rows, each row a 16 icon, a name and its value at the right.
- **Gallery** is a grid of a thread's media, newest first, with its other files listed under a second tab. A tile crops its image and names it in a tooltip. Anything without an image shows its icon and name. A deleted file keeps its tile or row and says “Unavailable”. An item opens in place of the grid, with Show in thread and Copy path in its footer. A recording plays there: a neutral play button beside its waveform, which is also the seek bar, with the time played and the length below. A video fits the space above one row of controls: play, the time played, a thin seek bar, the length and mute. A PDF is a column of its pages. Leaving a recording or video stops it, and only one plays at a time. An icon button opens the file in the system’s own app. The Files panel shows these files the same way.
- **Linked items** groups issues and pull requests, including pull requests linked from issues. Reuse the same detail view in the right panel and the selected item pane in Inbox.
- **Inbox** is a feed from integrations (issues, pull requests, mentions). Agents’ questions stay on their threads. Keep the list and filters in place when opening a detail. Offer only the sort and filter options the source supports. Hovering a row turns its age into Mark as read and Hide, whose menu holds until it changes or until a time. A row shows the source's icon, its reference, the title, a reason chip, and "In a thread" when it is being worked on.
- **Automations** has the tabs Tasks and Workflows. In Tasks, a row has a trigger icon, a name, a "when · where" line, the last run's status and a switch. Detail has Settings and Runs; Runs shows a red dot after a failure, and an automation whose last run failed opens there. Edits wait for Save, in a bar that shows only while something changed. Triggers come from the kinds the running extensions declare. Add trigger lists the schedule, then each source with its events in a submenu, then the rest. A source without an account shows Connect. Limit for events sits in Each run only while an event is a trigger. Once a machine is linked, a task that starts a thread picks where it runs from the menu a new thread has; below full access, linked machines are greyed with the reason. A row whose events wait says so and why, and events that started nothing share one row in Runs. A run with a problem shows its reason in full below its time and offers Run again, which repeats that run with what its trigger reported; Run now never does. A bot's routines are listed too, and the routine dialog shares the trigger editor and the run history.
- **Workflows** has the shape of Tasks. A row's switch turns what starts the workflow on and off, and is absent when nothing does. Steps lists what starts it, its steps in the words its author gave them, and a box that asks an agent for a change; nobody edits steps by hand. A run opens in place of the detail as a checklist. The step that needs you is open, with what to decide on above its choices, and a failed one shows why, with Try again and Stop. Choosing a workflow whose run waits for an answer opens that run. An open question puts a `status-warning` dot on the tab and counts on Automations in the sidebar. Never show a step's name from the code, JSON or an id. A template opens a page in the shape of New task, with its name, what starts it, its steps to read and only the choices it needs. Add workflow adds it at once, with no agent.
- **Machines:** List and Map tabs, Share and Set up machine. Set up machine lists the computers it can find first, those sharing a code on the same network on top, and picks one. Its code goes in one field that spaces itself, takes a pasted code or link and connects at the sixth character. Use pairing link opens its own step. SSH and cloud providers sit in a two-column grid below it. Back returns to the picker and keeps the fields of each method separate. Call each machine what its own Settings call it. A card shows the route that answered during pairing and its access in plain text. The dot after its name says whether it answers now, checked when the page opens, and names that and the last answer in a tooltip. The check button’s icon turns while a check runs and finishes its turn. Only an expired link says so in words, in place of its access. Cards sit in a grid of two columns in a narrow window, three or four as it widens, and keep one column’s width however few there are. In the narrowest cards the route joins the access line and Review or history moves under the sync switch. The tile on a card is a button that changes the machine’s icon. Its menu marks what the hardware was detected as, and picking that one follows detection again. Choices sync. Turning on sync keeps each card in place. Its switch stays on the card. When turning sync on, explain that automations and bots can run on either computer and edits sync automatically. Review and history open in a dialog for that computer. A setting changed on several computers offers Choose version, a menu of each version with its computer and when it changed. Mark the one in use in words and select none, since nobody has chosen yet. Hide its history until the last pending approval is resolved. On the map, a dot marks a computer awaiting review. Selecting the computer or its link shows the same sync controls as its card. Approval titles wrap so the person can read the whole name. A machine linked both ways is one card and one node with an arrow at each end. Routes name each address, such as Tailscale HTTP or Tailscale IP, and show it as http or https. In Share, open Access and Network from compact buttons under the link. Each takes its own step. Back keeps the invitation unchanged. One invitation works without choosing a device type. Share opens with its short code, time left and link, makes both again when the access level changes or they expire, and asks for nothing unless the route has no address or its code was cancelled and expired. Wrong tries show under the code in `status-warning`. After the fifth the code says it was cancelled and offers New code. Closing Share ends the code and the link. Use the "⋯" menu for actions such as Routes, Relink and Unlink machine. A selection's details float in a card beside the selected machine or link, and the map fills the page. Drag it or scroll on a trackpad to move it, and pinch or turn a mouse wheel to zoom around the pointer. An expired link says so in `status-warning`.
- **Extensions** is a page in the main pane, with Installed and Changes as tabs in its header. Its content is up to 980 wide. Add extension offers Local folder, Git URL and GitHub repository. Each opens a dialog for that source. Imports start disabled. Show compact cards, a name over a one-line description, in sections, with a switch or Install. Installed has three tiers: Always on (no switch), Built in (a switch, or “Needed by GitHub” in its place while an enabled extension depends on it), Added by you (a switch and a "⋯" menu with Check extension, Record change, Copy path and Remove). Remove asks first and is undone from Changes. One added from Git or GitHub also has Check for updates, and its details name the repository and branch and say what its code can’t reach. It updates on its own; an update that rewrites history or wants a new capability says “Update needs approval” in `status-warning` on the card and is approved from its details. A "Modified" state with "Reset to original" waits until the status reports a space copy shadowing a built-in.
- **A bot** is managed from one screen: the chat and an inspector. There is no bot home page, no description, and the inspector does not show the model.

## Icons

- UI icons come from MynaUI (`@mynaui/icons`, synced via `scripts/mynaui-icons.ts` into `apps/app/icons/`), using regular (outline) at rest and animating to solid when active (with instant swap under Reduce Motion). Pick a matching MynaUI glyph rather than hand-drawing an SVG.
- Prefer an icon to status text: the agent's logo for a model, a status icon for a state.
- **Status** uses a static 7px `text-interactive` dot for working, an eye for watching and a clock for scheduled. Needs you uses an exclamation mark inside a filled `status-warning` circle. Passed and failed use a circled check in `status-success` and a circled exclamation mark in `status-danger`, respectively.
- **Meaning is fixed:** the sparkle is an agent action (in `text-interactive` inside a describe box, plain elsewhere); the lightning bolt is Automations and nothing else; the moon is Snooze; the clock is a schedule.
- A brand or an agent is its real file from `assets/`. Never draw a stand-in, and never recolor one. A mark that is only black or white paints with `currentColor`, so it shows on light and dark.

## Words

- **The vocabulary:** thread, run, bot, machine, space, extension, settled. Not session, environment, profile or archived. A thread is settled or deleted, and a project is kept or removed; neither has an archive.
- A control is named for what it does: "Copy link", "Start thread", "Set up machine", "Reset to default".
- Before adding helper text, a subtitle or a toast, change the UI until the labels say it. Explanatory text is for a cost the user cannot undo, a step they must do first, or a format an input requires. Omit internal IDs and progress or completion messages that repeat a visible state.
- No counter in front of a heading or a label. Number only the steps of a process.
- Ages and durations are short: 12m, 2h, 1d, 1h 52m.
- The command in copy is `un`.

## Example data

- Projects are personal ones only: unblock, monodrive, vorea, fsearch, bot-box, configs. Never a work project's name.
- Bots are Chief of Staff, Shipwright, Courier and Radar. Machines are named like `donnes-pc` and `bot-box`.
- Use data the feature can really show: a real branch name, a real reference (`donnes/vorea #48`, `UNB-21`), a plausible time. Never invent a state the product does not have.

## Refuse these

Each was tried and rejected. When a design reaches for one, rework the part so it is not needed.

- A thread row of two or three lines.
- A "Needs you" or "Recent" section in the sidebar.
- A search input, a machine list, a settings gear or dividers in the sidebar.
- A rail of project icons beside the thread list.
- A bare pencil as the new-thread icon.
- The space switcher in the titlebar, or a space's name beside its avatar.
- Thread groups drawn as a tree or as lineage.
- A diff inside a thread. A change card names a change and opens its code elsewhere.
- A rail of message markers beside the transcript.
- A "Change with agent" menu, button or special mode.
- Extensions shown as a settings list.
- A subtitle, idea chips or a search and filter row on a browse page.
- A selection's details pinned to a corner of the map or placed between two machines.
- A mocked terminal standing in for a bot's computer; show its real desktop.
- Status written as text where an icon exists.
- A drawn stand-in for a brand or agent icon.
- A circle for the send button.
- An example about a shop checkout or any invented company; the showcase is Unblock building itself.

## How to work

- **In Paper:** use the file's tokens as CSS variables, put a new component on the Components artboard for the place it lives, and copy an existing part before drawing one. Screens are 1440 by 900.
- **In a prototype:** keep the surrounding app recognizable by building on the real sidebar and frame. Show labelled options side by side when the direction is not settled here.
- **In the native catalog:** run `cargo run --locked --example components` from `apps/app`. Add each implemented component and its variants to [the standalone example](apps/app/examples/components/) using the same helpers as the app.
- **In a view:** start with the component in `apps/app/views/view.js` or the owning extension. Give it content and actions. Let it own spacing, shape, focus and interaction. Add variants there and check for hand-built copies in other extensions. A missing primitive belongs in `packages/contracts`. Add new tokens to the theme and Paper too.
- **Before handing back:** compare the affected screens at full size and minimum width, in light and dark. Use a long title and enough rows to scroll to both ends. Check all four edges, the first and last rings, icon columns and trailing actions. Try hover, keyboard focus, open, dismiss and reopen. Remove unnecessary copy and check “Refuse these”.
- **Measure, don't eyeball.** Read the artboard's numbers from Paper (padding, gap, radius, size), draw the outer and inner edges over a snapshot of the app at 2x, and compare it with the artboard part by part. An edge, gap or radius that differs from Paper is a bug unless this file decided it. Something that opens, closes or moves is checked frame by frame, not only where it lands.
- **A visual bug becomes a rule.** When a review finds one, the fix adds the rule here or on the Components page, and to the app's geometry test, so the same kind of bug fails a test next time.

## Changing this file

A correction goes to the narrowest place that can enforce it: a value becomes a token in the contract, the theme and Paper; the shape of a part goes on the Components page; a judgment goes here, as a statement a screenshot can confirm or refute. Rewrite the rule that changed and delete what it replaced. This file holds what is decided, not how it was decided.
