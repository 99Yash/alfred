# Runbook: credential key rotation

> Issue [#1872](https://github.com/99Yash/alfred/issues/1872). Amends
> [ADR-0038](../decisions/ADR-0038-content-at-rest-posture-vendor-crypto-only-no.md).
> The first conversion is in [oauth-credential-vault-rollout.md](./oauth-credential-vault-rollout.md).

Use this procedure to replace the key that seals stored credentials. Use it when
you think that the key is known to another person, or when you change the key on
a schedule.

## Terms

- **Key ring.** The keys that the vault can use. `OAUTH_CREDENTIAL_KEK` is the
  current key. The vault seals with the current key only. The vault opens a value
  with the key that has the key id in the value.
- **Previous key.** A key in `OAUTH_CREDENTIAL_KEK_PREVIOUS`. This variable holds
  zero or more keys, with a comma between two keys.
- **Stale value.** A value that opens, but that is not in the version that `seal`
  writes, or that a previous key sealed. The re-seal pass writes it again.
- **Re-seal pass.** The `db:encrypt-credentials` command. It seals each plaintext
  value and each stale value again under the current key, in the version that
  `seal` writes. It locks each row that it reads, so a writer waits for it.

## Rules

- Do not remove a key from the ring before the check shows `stale 0`.
- Do not destroy an old key before a verified boot without it.
- Change the variables in two deploys, as in Step 2 and Step 3. A deploy runs the
  old process and the new process at the same time for a short period. Each of
  them must open the values that the other seals.

## Before you start

1. Make sure that every `server` process runs the code of #1872 or later. An
   older process cannot open with a previous key.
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
`account` and `integration_credentials` value with the ring. A value under a key
that is not in the ring stops the boot.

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

Then convert. The server can stay up:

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
  → every persisted secret is sealed in the current version under the current key.
```

The pass is one transaction. If it fails, it writes nothing. Run the check again
to see the cause.

## Step 5. Remove the old key

1. Delete `OAUTH_CREDENTIAL_KEK_PREVIOUS` on the `server` service. Let the deploy
   finish.
2. Make sure that the server boots.
3. Run the check of Step 4 again. It must print `0` for each total and exit `0`.
4. Open the app. Load the inbox, and use one MCP connection. This proves that the
   `integration_credentials` path and the MCP path open their values.
5. Destroy the old key.

## If a value does not open

The check counts the value as `unopenable`, and the convert command stops with
`unopenable_remaining`. There are two causes:

- **The key that sealed the value is not in the ring.** Add that key to
  `OAUTH_CREDENTIAL_KEK_PREVIOUS`, and do Step 4 again.
- **The value is not at its own row.** An `acv2` value opens only at the table,
  column, row, and user that it was sealed for. A value that someone copied from
  another row does not open. Treat this as a sign of database write access by an
  attacker. Clear the value, and connect the integration again. The statements in
  [Step 8 of the rollout runbook](./oauth-credential-vault-rollout.md#you-lost-the-key)
  clear the `account` and `integration_credentials` rows. The MCP provider clears
  an MCP value that does not open when it reads the connection.

## Roll back

If the new key causes a fault after Step 3, set `OAUTH_CREDENTIAL_KEK` to the old
key and `OAUTH_CREDENTIAL_KEK_PREVIOUS` to the new key. Both keys stay in the
ring, so each stored value still opens. Do not roll back after Step 5.

## Local development

Set the same variables in `apps/server/.env`. The commands read that file.
