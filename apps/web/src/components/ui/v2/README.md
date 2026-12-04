# App-grammar UI primitives

Alfred's production app design language, modeled on visitors.now. The primitives are the exports of `./index.ts`; the tokens and utility classes are in `apps/web/src/index.css`. The dev-only `/styleguide` route renders every primitive in both themes.

The full design study that informed these primitives lives at `archive/visitors-now/design-notes.md` in the repo root — a local-only, git-ignored snapshot, so it won't be present in a fresh clone.

Form consumers import `useAppForm` from `./form` directly. To add a form control, write it in `form-fields.tsx` and register it in `form.ts`.

## Color

Every light `-4` hue meets WCAG AA (4.5:1) as text on white and on its own `-1` tint. Purple is the one exception: `-4` is the brand accent (`--app-accent-from`), which meets AA on white but only 4:1 on its tint. In dark mode `-4` is a light pastel, so white ink on a `-4` fill fails there: use `text-app-bg-1`, which flips with the theme.

`.app-media` gives its subtree the dark token values and no background. Put it only on a surface that is dark in both themes, such as the rail over the weather video. A portal leaves the scope, so a menu that opens from inside it uses the normal themed tokens.

## Radius

Radius comes from what the element is, not from how round it should look. A container is its inner tier plus its padding: a `rounded-surface` menu with `p-1` holds `rounded-control` items. `cn()` knows the tier names, so a `className` override replaces the radius instead of adding a second one.

## Press and focus

Every interactive primitive carries `.app-press`. Small controls use `.app-focus`; fields and large surfaces use `.app-focus-inset`.

## Not yet built

- A `AppList` row primitive for the People page list-with-avatar-and-source layout.
- Empty-state primitive (small ringed icon + caption).
