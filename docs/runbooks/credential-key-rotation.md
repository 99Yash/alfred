# Runbook: credential key rotation

> Issue [#1872](https://github.com/99Yash/alfred/issues/1872). Amends
> [ADR-0038](../decisions/ADR-0038-content-at-rest-posture-vendor-crypto-only-no.md).
> The first conversion is in [oauth-credential-vault-rollout.md](./oauth-credential-vault-rollout.md).

Use this procedure to replace the key that seals stored credentials on a
schedule. A rotation alone is not the fix for a key leak. If you think that
another person knows the key, do [If the key leaked](#if-the-key-leaked).

## Terms

- **Key ring.** The keys that the vault can use. `OAUTH_CREDENTIAL_KEK` is the
  current key. The vault seals with the current key only. The vault opens a value
  with the key that has the key id in the value.
- **Previous key.** A key in `OAUTH_CREDENTIAL_KEK_PREVIOUS`. This variable holds
  zero or more keys, with a comma between two keys.
- **Stale value.** A value that opens, but that is `acv1`, or that a previous key
  sealed. The re-seal pass writes it again.
- **Re-seal pass.** The `db:encrypt-credentials` command. It seals each stale
  value again as `acv2` under the current key, bound to its row. It seals a
  plaintext value only with `--seal-plaintext`. It locks each row that it reads,
  so a writer waits for it.

## Rules

- Do not remove a key from the ring before the check shows `stale 0`.
- Do not destroy an old key before a verified boot without it.
- Change the variables in two deploys, as in Step 2 and Step 3. A deploy runs the
  old process and the new process at the same time for a short period. Each of
  them must open the values that the other seals.

## Before you start

1. Make sure that every `server` process runs the code of #1872 or later. An
   older process cannot open `acv2`, and it cannot open with a previous key.
2. Open the database connection of
   [Step 5 of the rollout runbook](./oauth-credential-vault-rollout.md#step-5-report-before-you-convert).
   The commands below use `TUNNEL_DATABASE_URL` from that step.

## Step 1. Make a new key

```bash
openssl rand -base64 32
```

Keep the new key and the old key in your password manager. Do not delete the old
key.

## Step 2. Add the new key to the ring

On the Railway `server` service, set `OAUTH_CREDENTIAL_KEK_PREVIOUS` to the new
key. Do not change `OAUTH_CREDENTIAL_KEK`. Let the deploy finish.

Now each process seals with the old key and opens with both keys.

## Step 3. Make the new key the current key

In one variable change, set:

- `OAUTH_CREDENTIAL_KEK` to the new key.
- `OAUTH_CREDENTIAL_KEK_PREVIOUS` to the old key.

Let the deploy finish. Make sure that the server boots. The boot gate opens each
`account` and `integration_credentials` value with the ring. A value in these two
tables that does not open stops the boot. The gate does not read the MCP tables.

## Step 4. Re-seal the stored values

Report first. This command writes nothing:

```bash
railway run \
  --service server \
  --environment production \
  --no-local \
  sh -c 'DATABASE_URL="$TUNNEL_DATABASE_URL" pnpm db:encrypt-credentials:check'
```

The command prints one line for each table, then the totals. `stale` is more than
zero, because the old key sealed those values. The command exits `1` while a
stale value stays.

Then convert. The server can stay up. The command does not seal plaintext. A
plaintext value stays, and the command exits `1`:

```bash
railway run \
  --service server \
  --environment production \
  --no-local \
  sh -c 'DATABASE_URL="$TUNNEL_DATABASE_URL" pnpm db:encrypt-credentials'
```

Expect:

```
  plaintext token fields remaining:  0
  stale envelopes remaining:         0
  unopenable token fields remaining: 0
  → every persisted secret is sealed as acv2 under the current key, bound to its row.
```

The pass is one transaction. If it fails, it writes nothing. Run the check again
to see the cause. The pass locks the tables one after the other, so a deadlock
with a writer can stop it. Then run it again.

A value that does not open stops the pass only in `account` and
`integration_credentials`. In an MCP table, the pass leaves the value, and the
check after the pass counts it as `unopenable`.

## Step 5. Remove the old key

1. Delete `OAUTH_CREDENTIAL_KEK_PREVIOUS` on the `server` service. Let the deploy
   finish.
2. Make sure that the server boots.
3. Run the check of Step 4 again. It must print `0` for each total and exit `0`.
4. Open the app. Load the inbox, and use one MCP connection. This proves that the
   `integration_credentials` path and the MCP path open their values.
5. Destroy the old key.

## The first `acv2` pass

The second deploy of #1872 (#1999) seals new values as `acv2`. The old values
stay `acv1` until a pass seals them again. Nothing runs the pass for you: the
boot does not run it, and no schedule runs it. Do Step 4 one time after that
deploy, with no change to the keys, and do it soon.

This pass is a security step. An `acv1` value opens at each row, so until the
pass, an attacker with write access to the database can move a value to
another row. The pass binds each `acv1` value to the row where it is at that
time. Thus a value that an attacker moved before the pass becomes a correctly
bound value.

After the check shows `stale 0`, no value in the database depends on `acv1`.
Each backup from before the pass still holds `acv1` values. The `open` code
still reads `acv1`. No code condition ends that. A follow-up release removes
the `acv1` read path (#2003). Run the check again just before that release
deploys. To restore a backup from before the pass after that release, deploy
the release of #1999, run the pass and the check, and then deploy the removal
release again.

## Do not roll back past #1998

After the first `acv2` write, do not roll back past #1998. The code before #1998
cannot open `acv2`. Its boot gate counts each `acv2` value in `account` and
`integration_credentials` as `unopenable`, and the server does not boot.

A rollback to #1998 is safe. That code opens `acv2`, and its pass does not seal
an `acv2` value again as `acv1`.

## If a value does not open

The check counts the value as `unopenable`. In `account` and
`integration_credentials`, the convert command stops with
`unopenable_remaining`, and the boot gate does not start the server. These are
the causes, the most likely first:

- **A call site sealed the value with the binding of the wrong row.** This is a
  code fault. The compiler does not see it. Find the call site that wrote the
  field, and fix it. Then clear the value, and connect the integration again.
- **The key that sealed the value is not in the ring.** Add that key to
  `OAUTH_CREDENTIAL_KEK_PREVIOUS`, and do Step 4 again.
- **The value is not at its own row.** An `acv2` value opens only at the table,
  column, row, and user that it was sealed for. A value that someone copied from
  another row does not open. Treat this as a sign of database write access by an
  attacker. Clear the value, and connect the integration again. The statements in
  [Step 8 of the rollout runbook](./oauth-credential-vault-rollout.md#you-lost-the-key)
  clear the `account` and `integration_credentials` rows. The MCP provider clears
  an MCP value that does not open when it reads the connection.

## If the key leaked

A new key does not protect a value that the attacker already has. With the old
key, each backup and each dump of the database is plaintext to the attacker. Do
not re-seal the old values: with the old key, an attacker can also make a value
that opens, and the pass would seal it again under the new key. Do these steps:

1. Revoke each grant at its provider: Google, GitHub, Vercel, and each MCP
   server. Then each token that the attacker holds stops working.
2. Scale the `server` service to zero replicas.
3. Clear the `account` and `integration_credentials` values with the statements
   in
   [Step 8 of the rollout runbook](./oauth-credential-vault-rollout.md#you-lost-the-key).
   Without them, the boot gate stops the boot, because no old value opens.
4. Make a new key (Step 1). Set `OAUTH_CREDENTIAL_KEK` to the new key. Do not put
   the old key in `OAUTH_CREDENTIAL_KEK_PREVIOUS`.
5. Scale `server` to one replica. Sign in again, and connect each integration
   again. The MCP OAuth provider clears each MCP OAuth value that does not open
   when it reads the connection. An MCP API key that does not open fails when the
   connection uses it. Remove each MCP API key, and add it again.
6. Destroy the old key.

## Roll back

If the new key causes a fault after Step 3, set `OAUTH_CREDENTIAL_KEK` to the old
key and `OAUTH_CREDENTIAL_KEK_PREVIOUS` to the new key. Both keys stay in the
ring, so each stored value still opens. Do not roll back after Step 5.

## Local development

Set the same variables in `apps/server/.env`. The commands read that file.
