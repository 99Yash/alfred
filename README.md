# Alfred

A personal AI assistant for one user on many devices. It runs background workflows (daily briefings, email triage, meeting prep) and answers questions about your day.

Start with the [`docs map`](./docs/README.md) when you change code or docs. Each non-obvious choice has a numbered ADR under [`docs/decisions/`](./docs/decisions/), indexed from [`decisions.md`](./decisions.md). Read the ADRs that touch your change before you propose an architecture change.

## Environment variables

Server keys go in `apps/server/.env`. Browser Vite keys go in `apps/web/.env`. The root `.env.example` is the template.

Required server keys:

| Var                          | Purpose                                      |
| ---------------------------- | -------------------------------------------- |
| `DATABASE_URL`               | Postgres connection string                   |
| `REDIS_URL`                  | Redis connection string                      |
| `BETTER_AUTH_SECRET`         | >=32-char random string                      |
| `BETTER_AUTH_URL`            | Server base URL                              |
| `ALFRED_ALLOWED_EMAIL`       | Comma-separated emails allowed to sign up    |
| `RESEND_API_KEY`             | Transactional email                          |
| `RESEND_FROM_EMAIL`          | Sender address                               |
| `GOOGLE_OAUTH_CLIENT_ID`     | Google sign-in + Workspace integration OAuth |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Google sign-in + Workspace integration OAuth |
| `GOOGLE_OAUTH_REDIRECT_URI`  | Workspace integration callback URL           |
| `GITHUB_APP_ID`              | GitHub App installation-token flow           |
| `GITHUB_APP_SLUG`            | GitHub App install URL                       |
| `GITHUB_APP_CLIENT_ID`       | GitHub App user-to-server OAuth              |
| `GITHUB_APP_CLIENT_SECRET`   | GitHub App user-to-server OAuth              |
| `GITHUB_APP_PRIVATE_KEY`     | GitHub App JWT signing key                   |
| `GITHUB_WEBHOOK_SECRET`      | GitHub webhook HMAC verification             |
| `GITHUB_APP_REDIRECT_URI`    | GitHub App callback URL                      |

`ENTITY_ID_NAMESPACE` (ADR-0067) is the HMAC namespace for content-addressed stable entity IDs. The schema marks it optional, but each user-model projection writer refuses to run without it. **Back it up like an auth secret: a change re-mints every entity ID on replay.**
