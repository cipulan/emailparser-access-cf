# Email Parser Worker — Cloudflare Access Login Code

A Cloudflare Worker that parses **Cloudflare Access one-time login code**
emails using `postal-mime` and forwards just the code to a personal
WhatsApp number through a self-hosted [WAHA](https://waha.devlike.pro/)
instance, so the code can be copied from WhatsApp instead of opening the
mailbox.

Same pattern as [`emailparser-tunnel-cf`](https://github.com/cipulan/emailparser-tunnel-cf),
with OTP-specific hardening (below).

Example WhatsApp message:

```
🔐 *Cloudflare Access*
Host: app.example.com
Kode: ```123456```
Berlaku ±10 menit, sampai 11.44 WIB. Jangan bagikan kode ini.
```

## How it works

```
Cloudflare Access ──email──▶ Gmail ──filter auto-forward──▶
Cloudflare Email Routing (custom address) ──▶ this Worker ──▶ WAHA ──▶ WhatsApp
```

1. Gmail receives the code email at the address in the Access policy.
2. A Gmail filter auto-forwards it to a Cloudflare Email Routing address.
3. Email Routing delivers it to this Worker.
4. The Worker extracts hostname + code and sends them via
   `POST {WA_API_URL}/api/sendText` to the destination number.

## Safety rules built in

- **Only the code is forwarded, never the magic login link.** The email also
  contains a "Log in" link that logs in whoever opens it, no code entry
  needed. That link is deliberately never extracted.
- **Sender check:** only `noreply@notify.cloudflare.com`.
- **DKIM/DMARC check:** an `Authentication-Results` header must show
  `dkim=pass` or `dmarc=pass` for `notify.cloudflare.com`
  (`REQUIRE_DKIM_PASS`, default `"true"`). The original DKIM signature
  survives Gmail auto-forwarding, so the real path still passes, while a
  spoofed email sent straight to the routing address is dropped.
- **Hostname allowlist:** only hostnames under `ALLOWED_HOST_SUFFIX`
  (a secret, e.g. `example.com`, so real hostnames never appear in this
  repo; unset allows all), and the hostname in the body must match the
  subject.
- **Personal number only, as a secret.** The destination is `WA_CHAT_ID`
  (a secret, not committed), so codes never land in a WhatsApp group.
- Codes are never written to Worker logs.

> ⚠️ Whoever can read that WhatsApp chat can log in as you while a code is
> valid (±10 minutes). Raising the Access application's
> **Session duration** also reduces how often a code is needed at all.

## Setup

### 1. Gmail filter

First add the Email Routing address (step 2) as a forwarding address in
Gmail (**Settings → Forwarding and POP/IMAP**) and confirm the verification
email, then create a filter:

- From: `noreply@notify.cloudflare.com`
- Subject: `Cloudflare Access login code`
- Action: **Forward it to** the Email Routing address
  (optionally also *Skip Inbox* / apply a label; keeping the original in
  the mailbox is fine and acts as a fallback)

### 2. Cloudflare Email Routing

In the zone dashboard (**Email → Email Routing → Routing rules**), create a
custom address, e.g. `access-otp@example.com`, with action
**Send to a Worker** → `emailparser-access-cf`.

### 3. Deploy the Worker

Either connect this repo in **Workers & Pages → Create → Import a
repository** (auto-deploy on push, like `emailparser-tunnel-cf`), or:

```bash
npm install
npm run deploy
```

### 4. Configure secrets (never commit these)

```bash
wrangler secret put WA_API_URL
wrangler secret put WA_API_KEY
wrangler secret put WA_CHAT_ID
wrangler secret put ALLOWED_HOST_SUFFIX
```

- `WA_API_URL`: WAHA base URL (`https://api-wa.example.com`) or the full
  endpoint (`https://api-wa.example.com/api/sendText`) — both work.
- `WA_API_KEY`: the WAHA API key, sent as the `X-Api-Key` header.
- `WA_CHAT_ID`: personal destination number. `62812...`, `+62 812-...`,
  and a full `62812...@c.us` chatId are all accepted.
- `ALLOWED_HOST_SUFFIX`: only forward codes for hostnames under this
  suffix (e.g. `example.com`). Kept as a secret so the real domain does
  not appear in this public repo.
- `WA_SESSION` (in `wrangler.toml` `[vars]`, default `"default"`): WAHA
  session name.

### 5. Test

Open a protected hostname (e.g. `https://app.example.com`), request a
login code, and check WhatsApp. The `workers.dev` URL also answers a plain
health check: `emailparser-access-cf: ok`.

## Local testing

```bash
npm run test:local -- /path/to/sample.eml   # .eml files are gitignored
npx tsc --noEmit
```

The test masks the extracted code in its output. Never commit a real `.eml`:
it contains a live code and a magic login link.

## Local `.dev.vars` example

```
WA_API_URL=https://api-wa.example.com/api/sendText
WA_API_KEY=your-waha-api-key
WA_CHAT_ID=6281234567890
ALLOWED_HOST_SUFFIX=example.com
```
