# App-grammar UI primitives

Alfred's production app design language, modeled on visitors.now. The primitives are the exports of `./index.ts`; the tokens and utility classes are in `apps/web/src/index.css`. The dev-only `/styleguide` route renders every primitive in both themes.

The full design study that informed these primitives lives at `archive/visitors-now/design-notes.md` in the repo root — a local-only, git-ignored snapshot, so it won't be present in a fresh clone.

Form consumers import `useAppForm` from `./form` directly. To add a form control, write it in `form-fields.tsx` and register it in `form.ts`.

## Color

Every light `-4` hue meets WCAG AA (4.5:1) as text on white and on its own `-1` tint. Purple is the one exception: `-4` is the brand accent (`--app-accent-from`), which meets AA on white but only 4:1 on its tint. In dark mode `-4` is a light pastel, so white ink on a `-4` fill fails there: use `text-app-bg-1`, which flips with the theme.

A person's avatar uses `<Avatar tone={personTint(email ?? name)} />`. The hash picks from the hues that meet AA on their tint, so purple is not in the set. Red is not in the set, because red means urgent.

Under `prefers-contrast: more`, the `--app-fg-*` and `--app-bg-a*` tokens mix toward `--app-fg-4`, and the focus ring is solid. Under `forced-colors: active`, focus and menu highlights show a `Highlight` outline. Both live in `index.css`, so a component needs no change.

`.app-media` gives its subtree the dark token values and no background. Put it only on a surface that is dark in both themes, such as the rail over the weather video. A portal leaves the scope, so a menu that opens from inside it uses the normal themed tokens.

## Radius

Radius comes from what the element is, not from how round it should look. A container is its inner tier plus its padding: a `rounded-surface` menu with `p-1` holds `rounded-control` items. `cn()` knows the tier names, so a `className` override replaces the radius instead of adding a second one.

## Press and focus

Every interactive primitive carries `.app-press`. Small controls use `.app-focus`; fields and large surfaces use `.app-focus-inset`.

## Icons and loading

`AppButton`, `IconButton`, and `ArtifactIconButton` set the default size of each lucide icon inside them with `LucideProvider`, one size for each button size. A child icon needs no `size` prop. An icon's own `size` prop or `size-*` class still wins.

Use `AppSpinner` for a loading glyph and `AppSkeleton` for a placeholder bar. Do not write `animate-spin` by hand, and do not use `animate-pulse` for a placeholder bar. A pulse on a status dot or a stream cursor is not a placeholder, so it keeps `animate-pulse`. The spinner stops when it is off screen or the tab is hidden. Both hold still under reduced motion.

## Empty states and list rows

`AppEmpty` is the empty state: a small ringed icon, a title, a caption, and an optional action. Put it in an `AppCard` with `padded={false}` when the empty state replaces a card. Use `size="sm"` for a start-aligned caption inside a feed or the rail.

`AppListRow` is the row layout: a leading avatar or icon, a one-line title and description, and a trailing action. It has no surface. The caller wraps it in an `AppCard`, a `Link`, or a divided list.

`MiddleTruncate` (`../middle-truncate.tsx`) cuts a one-line name in the middle, so its end stays visible. Its `title` carries the full name.
