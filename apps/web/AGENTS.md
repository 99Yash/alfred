# Alfred Web Guidance

## Browser Boundary

- Browser runtime code may import these browser-safe packages: <!-- browser-safe-packages:start -->
  - `@alfred/contracts` — shared Zod schemas, inferred types, constants, and small boundary helpers.
  - `@alfred/sync` — Replicache keys, mutators, and synced read-model schemas.
  <!-- browser-safe-packages:end -->
- Browser runtime code must not import runtime values from: <!-- forbidden-runtime-packages:start -->
  - `@alfred/http`, `@alfred/auth`, `@alfred/db`, `@alfred/env`, or `@alfred/ai`.
  <!-- forbidden-runtime-packages:end -->

## Feature Ownership

- Keep route entry files thin: route declaration, search and param validation, loaders, and composition.
- Colocate a feature's components, hooks, state, schemas, and helpers with that feature. The feature owns its implementation; other features should consume its public surface rather than reach into private files.
- Put code in top-level `components`, `hooks`, or `lib` only when it is generic and more than one feature uses it. Code that looks similar is not shared infrastructure.

## Preview And Debug Isolation

- Preview and debug routes are development surfaces, not production dependencies. Production routes and features must not import their fixtures, route modules, or debug-only helpers; previews may compose production components instead.
- Preview/debug code must not trigger production writes, background work, analytics, or provider calls. Gate the route itself from production when it exposes internal data or controls.

## Storage

- Prefer existing Replicache and storage abstractions over direct IndexedDB access. Wrap repeated use of other browser storage APIs rather than scattering calls.

## React

- Effects synchronize with external systems. Clean up subscriptions, timers, object URLs, and pending work, and avoid post-unmount updates.
- Render loading, error, empty, and populated states for every asynchronous surface.
