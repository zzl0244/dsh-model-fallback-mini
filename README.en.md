# dsh-model-fallback-mini

> When the primary model hits a quota limit, a rate limit, an authentication failure or a
> provider outage, the plugin switches to a **fallback route inside the same turn** instead of
> letting that turn fail. Zero runtime dependencies; it mounts only the host's `llm` and
> `webServer` services.

[中文](README.md)

## What it solves

A conversation often dies on the primary model: quota exhausted, HTTP 429, an invalid token,
an upstream 5xx. The default behaviour is an outright error, and the user has to switch models
and ask again. This plugin watches the `agent/request-finish` waterfall for such **hard failures** (DSH 0.4.0+;
the official `llm-retry` gets its backoff retries first, and the fallback only takes over once
those are exhausted or the error code is not retryable), reroutes, and announces the reroute
first so the conversation stays coherent.

## How it works

```
model request → fails
   ↓ is it a "hard failure"?
not hard ─────────────────→ rethrown unchanged (no interference)
   ↓ hard
pre-check: is a fallback route usable?
   ├─ no  → rethrown unchanged (never substitute a worse model)
   └─ yes
        ↓
announce "primary X failed (QUOTA: …), switching to Y" (inserted into the session context)
        ↓
resend the same request on the fallback route
        ↓
success → the turn ends normally, the user barely notices
failure → remember it, try the next fallback route (at most 3, in configured order)
all failed → throw the last error
```

- A **hop loop** (one hop per target route) wraps an **in-hop attempt loop** (at most one repair
  attempt per hop).
- **Re-entry guard**: the fallback and repair calls this plugin issues carry an internal mark
  and are let through untouched ⇒ a failing fallback request cannot recurse forever.
- **Only hard failures count**: quota, auth, missing credential, unknown model, rate limit and
  server errors by default (see below). Content refusals, context-window overflow and
  unsupported options are **not** hard failures ⇒ they are never masked by a fallback.

## Configuration

The plugin row `model-fallback-mini` (also editable in the settings panel):

| Key | Type | Meaning |
|---|---|---|
| `fallbacks` | `{provider, model}[]` | 1–3 fallback routes, tried in order. **Empty by default = disabled** |
| `heads` | `{provider, model}[]` | Optional: only these primary models may fall back; empty = any primary model |
| `codes` | `string[]` | Optional: replaces the default hard-failure code set wholesale. Must be non-empty when given |
| `quotaText` | `string[]` | Optional: extra quota keywords (regex strings); text evidence wins over the error code |

### Default hard-failure codes

```
QUOTA  ACCOUNT_QUOTA  ACCOUNT_SIGN_IN_REQUIRED  ACCOUNT_TOKEN_INVALID
AUTH  INVALID_CREDENTIAL  MISSING_CREDENTIAL  NO_CREDENTIAL_STORE
NO_ADAPTER  UNKNOWN_MODEL  MODEL_UNSUPPORTED  RATE_LIMIT  SERVER
```

### Quota word list (text evidence wins over the error code)

```
weekly usage limit
reached … usage limit
usage limit (reached|exceeded|exhausted)
quota (exceeded|exhausted|reached)
insufficient (quota|balance|credits)
out of (credits|budget)
余额不足 / 额度(用完|耗尽|不足)
```

## Settings page

The client half provides a panel under **Settings → Plugins → Model fallback**: add or remove
fallback routes (provider / model can be picked from the locally configured model catalog),
restrict which primary models may fall back, and see whether the plugin is enabled. The data
goes through the host HTTP API:

| Route | Method | Purpose |
|---|---|---|
| `/api/model-fallback-mini/config` | GET/PUT | Read / write the plugin configuration |
| `/api/model-fallback-mini/models` | GET | List the locally available providers / models to pick from |

## Install

### From the GitHub repository (recommended)

```js
plugin_manager({
  action: "install_bundle",
  target: "git+https://github.com/zzl0244/dsh-model-fallback-mini.git",
})
```

Or:

```bash
dsh plugin --profile web add git+https://github.com/zzl0244/dsh-model-fallback-mini.git
```

### From a local directory (development)

```js
plugin_manager({ action: "install_bundle", target: "/absolute/path/to/dsh-model-fallback-mini" })
```

The plugin only inserts one row in its own `cordis.patch.yml`; it never edits the profile's
`cordis.patch.yml`. Host-side changes need a DSH restart; client-side changes arrive through
HMR.


### LAN install (read-only package repository on the NAS)

On the same LAN you can pull the prebuilt package straight from the read-only repository on
the NAS (**no GitHub, no npm** involved):

```bash
dsh plugin --profile web add http://192.168.2.108:8901/dsh-model-fallback-mini-0.1.0.tgz
```

## Caveats and limitations

- **A fallback request is billed at the primary model's price**: the usage of the rerouted turn
  is still accounted against the primary model. Prefer a local or free model as the fallback.
- **The fallback may be weaker than the primary** (context window, reasoning levels, image
  input). The plugin does not check capability differences; the fallback model's own limits
  decide the outcome.
- **Credentials are separate**: each fallback route needs its own credentials configured in
  DSH, otherwise that hop fails with `MISSING_CREDENTIAL` and the plugin moves on to the next.
- The plugin only handles **model request** failures. It does not retry tool calls and does not
  retry a request that already succeeded.

## Tests

```bash
node --test test/*.test.mjs
```

## DSH 0.4.0 compatibility (2026-12-27)

- `agent/request-error` was removed in DSH 0.4.0-rc.1; the listener moved to `agent/request-finish`. That event fires for every finished attempt (including successful ones), so the listener first checks `reason.kind === 'error' || 'aborted'`, then reads the failure from `reason.failure` and the provider from `config.provider`.
- `engines.dsh`: `>=0.4.0-rc.1 <0.5.0-0`; version `0.2.2 → 0.2.3`.
- Verified: `node --test test/*.test.mjs` **41/41** (added the successful-attempt pass-through case).

## License

[MIT](LICENSE)
