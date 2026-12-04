# Browser security headers (#295)

Two files own the security headers:

- API (`api.alfred.beauty`): `packages/http/src/middleware/security-headers.ts`.
- Web (`alfred.beauty`): `docker/web.Caddyfile`. Its comments give the reason for each
  directive.

`docker/web.Caddyfile` is the only web Caddyfile. The web service builds from
`docker/web.Dockerfile`, so Railpack does not generate or read a Caddyfile for it. A
Caddyfile at the repo root is not deployed; do not add one.

Set the `WEB_CSP_*` Caddy variables per Railway environment when a preview or staging
deploy points at a different API, PostHog region, or Sentry ingest region. Do not widen
to `*`.

## Editing the inline bootstrap scripts

`script-src` pins the two inline `<script>` blocks in `apps/web/index.html` by hash. If
you edit either block, regenerate its hash in `docker/web.Caddyfile`, or the browser
blocks it. `packages/http/test/security-headers.test.ts` fails on a stale hash. This
command prints the current hashes:

```sh
python3 - <<'PY'
import re, hashlib, base64
html = open("apps/web/index.html").read()
for m in re.finditer(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", html, re.S):
    print("sha256-" + base64.b64encode(hashlib.sha256(m.group(1).encode()).digest()).decode())
PY
```

## After a CSP change

The `deploy-production` workflow checks that the headers are present. It cannot sign in.
So load `https://alfred.beauty` in a browser and confirm that the DevTools console shows
no CSP violation during sign-in, the chat stream, an artifact preview, an email preview,
the weather hero, and the PostHog and Sentry calls. Fix a violation by widening one
directive to one origin. Never fall back to `'unsafe-inline'` or `*`.
