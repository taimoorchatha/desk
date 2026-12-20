# Hosted spec: reaching desk from a web address

Status: draft strategy for the owner, 2026-12-16. Nothing here is built yet.

**Why:** the owner said "not a desktop client, I would like to hit like desk.com or whatever, and have it run from there." Earlier: "is there a way we can make it real quick to download from the browser? like make a client that does all the setup seamless?" and "we should be able to login from the desk app itself."

That is three asks:
1. **Install from the browser, fast,** with no setup by hand.
2. **A web address to go to,** from any of the owner's devices.
3. **Sign in from desk's own page,** not from a terminal.

desk is self-hosted by design. It binds `127.0.0.1`, keeps its data on the owner's machines, and puts every request through the guard. No domain is owned yet. This spec compares the ways a web address could lead to a working desk, and recommends a path that keeps desk the owner's.

**Read first:** `docs/principles.md` (especially "Yours", "Safe by structure" and "Guard rails are defaults, not limits"), `CLAUDE.md`, `PLAN.md` (2.1, 2.3, 4.8, M4 and section 7), `docs/spec/release-v0.1.md` (V: `desk link`; W: `install.sh`), `docs/spec/signin.md`, `docs/spec/cloud.md` (decision 1, FN), `docs/spec/tonight.md` (O9, O13, O23, the guard-rail list), `src/http/guard.ts`, `src/serve.ts`, `src/http/routes.ts` (`setup`, `withSecurityHeaders`).

## The answer in one paragraph

Nothing that runs desk on the owner's own machine can skip one install step, so "go to a web address and use desk" has two halves:
- **Getting desk running:** a page with one line to paste. It installs the checked binary as a login service and opens a browser tab that is already signed in.
- **Finding it again from anywhere:** a private address on the owner's own network (Tailscale Serve), where a new device signs in by typing a code into a desk tab that is already signed in.

Neither half needs a domain, a server we run, or any change to where data lives. A public address through a relay we operate is possible later, and this spec says what it costs and what must come first. Hosting desk for people, or serving desk's page from our domain, is not recommended.

## What the guard assumes today (main, read 2026-12-16)

Any web address other than `127.0.0.1` runs into these, so every option below is measured against them.
- **Bind:** `Bun.serve({hostname: "127.0.0.1"})` in `src/serve.ts`. Nothing off the machine can connect.
- **Host:** must be exactly `127.0.0.1:<port>` or `localhost:<port>`, else 421. This is the DNS-rebinding defence.
- **Origin:** must be `http://127.0.0.1:<port>` or `http://localhost:<port>` on every non-GET request and every WebSocket upgrade, else 403.
- **Body:** non-GET requests must be `application/json`, else 415.
- **Session:** an `HttpOnly; SameSite=Strict` cookie, minted only by `/setup?code=<64 hex>`. A setup code works once, within 10 minutes. The cookie has no `Secure` flag and no expiry yet; signin.md's SA adds expiry, and `owner/n9-cookie-per-port` names it per port.
- **Headers:** `X-Frame-Options: DENY`, `nosniff`, `no-store` on guarded responses. The static `/` bundle is served without the guard and answers any Host (O13).
- **No CORS headers,** so no other origin can read an answer.

The rule that follows: **every way of reaching desk from a name other than `127.0.0.1` widens the Host and Origin lists.** Principle 6 lets the owner do that, visibly. The question for each option is how wide the widening is, and who else then holds power over desk.

## The options

"Clicks to first chat" counts actions from a Mac with no desk to the first reply, with an Anthropic key at hand. Pasting a key and pressing Connect count as two.

### (a) A static app at a domain that connects to the owner's desk

The page comes from our domain; desk runs on the owner's laptop or box. There are two ways for the page to reach desk.

**(a1) The page calls `127.0.0.1` directly.**
- **How:** Chrome's Local Network Access (its blog says the prompt launched in Chrome 142) lets an `https` page call loopback if the page passes `targetAddressSpace: 'loopback'` (Chrome's guide calls it mandatory) and the user accepts a permission prompt. Plain `http` pages can't ask. Safari and Firefox weren't checked.
- **Clicks:** everything in (d) to install desk, then open the domain, Connect, and accept the prompt. It adds steps; it removes none.
- **What we see:** every page load. And our JavaScript runs holding the owner's session, so whatever desk can do, our page can do.
- **Against the guard:** the Origin list must accept `https://<domain>`. The `SameSite=Strict` cookie isn't sent cross-site, so the session would become a header token stored on our origin. Then an XSS on our site, a compromised CDN or a hijacked domain is code execution on every owner's machine at once. Only a click-through browser prompt stands in the way.
- **Cost:** a domain and static hosting (free on GitHub Pages or similar).
- **Legal and trust:** we would serve code with shell power over every user's machine, which makes our site a mass-compromise target.
- **Principles:** fails both. It isn't "Yours": the page that runs desk is ours, and desk can't edit it, which breaks the core tenet that desk changes itself. It isn't "Safe by structure": a browser prompt is hope, not structure.
- **Verdict: no.**

**(a2) The page reaches desk through a relay (the vscode.dev shape).**
- **How:** desk dials out to our relay; our page talks to the relay; the relay joins the two. This is how vscode.dev reaches `code tunnel`.
- **What we see:** relay metadata always. Content only if the relay ends TLS. Even with end-to-end encryption inside, our page holds the keys, so in practice we control everything.
- **Against the guard:** the same as (a1), plus a public path to desk.
- **Verdict: no,** for the same reasons as (a1). It also makes us run a relay.

### (b) The domain provisions a private box for the owner

The owner signs in at our domain, picks exe.dev or AWS, and gets a desk box they open in the browser.
- **How the box gets made:** our service would need to create VMs in the owner's account. exe.dev's sign-up is interactive over SSH (cloud.md FE), and AWS would need the owner's credentials or a cross-account role. Either way **our server holds keys to the owner's boxes.** The alternative is to create the boxes in our own account and bill for them, which is (c) with one tenant per VM.
- **How the browser reaches the box:**
  - exe.dev's proxy ends TLS, so exe.dev reads the traffic, and its identity headers can be forged against a loopback listener (cloud.md).
  - Tailscale Serve on the box is cloud.md's FN.
  - The laptop gateway is cloud.md's C4.
- **Clicks:** about 8 to 10, with a few minutes' wait, and no terminal if we hold the provider credentials.
- **What we see:** everything those credentials reach, which means the box and everything on it.
- **Cost:** the owner pays the provider (exe.dev $15/mo; AWS about $17.50/mo, from cloud.md). We pay for a web service that stores cloud credentials, and its security.
- **Legal and trust:** holding customers' cloud credentials is a high-value target, and a breach is our breach.
- **Principles:** this is "Yours" only if the owner's own desk drives the provisioning, and cloud.md already does that from Settings → Machines with credentials that never leave the laptop.
- **Verdict:** **yes to boxes, no to the domain making them.** cloud.md C1 and C2 cover it from the laptop. The domain's page may link to it, and nothing more.

### (c) A hosted multi-tenant desk service

We run desk for many people at `desk.<domain>`.
- **Clicks:** about 6 (sign up, verify email, paste key, Connect, type, send). It is the only option with no install and no terminal.
- **What we see:** everything: transcripts, files, API keys, and shell access.
- **Against the guard:** the guard assumes one owner. Tenants would be kept apart only by the sandbox or a VM each. A sandbox escape is then a cross-tenant breach. And because desk edits its own core, each tenant needs a VM of their own anyway.
- **Cost to us:**
  - about $8 to $17.50 a month of compute per tenant before any model use (cloud.md's table: $8 to $12 on Lightsail or Hetzner, about $17.50 on AWS; exe.dev's $15 Personal plan is for one person, not for resale);
  - operations, support, payments, abuse handling and incident response.
- **Legal and trust:**
  - we become the data controller or processor for every user's data, with privacy law duties, a privacy policy, data-processing terms and breach notification;
  - shell access attracts abuse (mining, spam, phishing hosting), so we would need abuse handling and answers to law-enforcement requests;
  - offering access to a model vendor's models to third parties falls under the vendor's commercial terms (not checked).
- **Principles:** fails "Yours" outright. PLAN.md section 7 rules it out ("a hosted cloud"), and PLAN 2.3's money idea is a relay, not a hosted desk.
- **Verdict: no.**

### (d) A one-line install from a web page, then auto-open

A page shows one line, `curl -fsSL https://<site>/install.sh | sh`, with a copy button. The installer checks the binary's SHA-256 (W), installs it, installs desk as a login service (M4's `desk service install`), and opens a browser tab already signed in (`desk open`, VA1).
- **Clicks:** open page, Copy, paste into Terminal and press Return, paste key, Connect, send: about 6, with one terminal paste. The roughly 100 MB download is the slow part.
- **What we see:** download logs at whoever hosts the page and the release (GitHub, or our domain's host). Nothing after install.
- **Against the guard:** no change. The tab opens at `http://127.0.0.1:<port>` through `/setup`, as `desk link` does today.
- **Supply-chain risk:** whoever controls the page or the release controls what gets installed. A checksum fetched from the same release only catches corruption, not a hostile release. Mitigations:
  - CI-only builds;
  - GitHub attestations, once the repo is public (O23);
  - a "verify first" three-line variant on the page;
  - no third-party script on the page;
  - `install.sh` puts its body in one function called on its last line, so a download cut short by `curl | sh` runs nothing. Today's `install.sh` runs line by line.
- **Cost:** $0 with GitHub Pages and Releases from a public repo. A domain is optional, about $10 to $20 a year (typical retail, not checked).
- **Legal and trust:** we publish software under Apache-2.0, nothing more. It is low.
- **Principles:** fully "Yours" and "Safe by structure". The owner's machine, the owner's data, and the guard unchanged.
- **Verdict: yes, first.**
- **A double-click installer** (`.pkg` or `.dmg`) would avoid Terminal. A browser download is quarantined, so it needs Developer ID signing and notarization ($99 a year, PLAN 2.3). The owner asked for no desktop client, and this would still only be an installer; it's open question 3.

### (e) A per-desk public address through a passthrough relay (the Home Assistant shape)

Not one of the four asked about, but it is the closest real match to "hit desk.<domain> and use my desk".
- **How it works:**
  - Each desk gets a random subdomain, `<random>.<domain>`.
  - desk dials out to our relay, which reads only the TLS SNI name and passes the still-encrypted bytes to that desk.
  - TLS ends on the owner's machine, with a Let's Encrypt certificate kept there.
  - desk's own page is served by desk, so self-editing still works.
- **Clicks:** (d) on the first machine, then "Get my address" once. From another device: open the address, Sign in, and type a code on a signed-in tab (VB).
- **What we see:** IPs, subdomains, timing and byte counts, but not content.
  - **The honest caveat:** we control the domain's DNS, so we could get a certificate for any subdomain (or a wildcard), point the name at our own server and end TLS there. To the owner's browser that server *is* desk's origin: it receives the cookie and the page's stored token, and can take over the session. Passkeys don't help, because they are bound to the name, and we would hold the name. So would anyone who takes over our registrar account, DNS or relay. Certificate Transparency logs would show the certificate and desk can watch for ones it didn't request, wildcards included, but that only detects a takeover after it starts.
- **Against the guard:**
  - The guard adds one exact Host (`<random>.<domain>`) and Origin (`https://<random>.<domain>`), on a listener used only for the relay, whose TLS name must equal the Host (inside TLS the Host header is whatever the client sends).
  - desk is then reachable from the whole internet, and its sign-in is the only gate. The same is true of every public remote-access service, Home Assistant's included.
  - Every desk shares one parent domain, so without more, one desk's page is same-site with every other desk and can set cookies for all of them. So the parent must be on the Public Suffix List first (Nabu Casa's `ui.nabu.casa` and Tailscale's `ts.net` are; getting listed and shipped in browsers takes months), and the cookie uses the `__Host-` prefix.
  - So passkeys (VE), the second token (signin SH), the CSP (EG), O13 (the static page checks Host), the Public Suffix List entry and rate limits must land before it.
- **Cost to us:**
  - a domain;
  - a small relay server: cloud.md's table puts small Lightsail or Hetzner boxes at $8 to $12 a month;
  - bandwidth, uptime and on-call time.
- **Cost to the owner:** $0, or a fee; Home Assistant Link charges $6.50 a month or $65 a year (re-read 2026-12-16).
- **Legal and trust:**
  - we run a network service, so we need terms, a privacy policy (we log IPs and names), an abuse contact, and answers to requests for metadata;
  - the relay code should be open and self-hostable, as PLAN 2.3 says.
- **Principles:**
  - **"Yours":** mostly. The data stays home; metadata passes through us.
  - **"Safe by structure":** weaker than (f). A public listener has the internet as its attackers.
- **Verdict:** **later, optional, with its own spec** (VD, VE), and only if the owner wants desk from computers that aren't theirs.

### (f) A private address on the owner's tailnet (Tailscale Serve)

Also not one of the four, and the cheapest real answer today. cloud.md (FN) and PLAN M4 already plan it.
- **How:** Tailscale Serve proxies `https://<machine>.<tailnet>.ts.net` to desk's remote port, `http://127.0.0.1:<remote port>` (see the Host point below).
  - Only devices in the owner's tailnet, under its access rules, can connect. A tailnet can hold other people (Personal allows 6 users) and tagged servers, so desk also checks the login (below).
  - TLS ends on the owner's device, with keys Tailscale never sees (Tailscale's HTTPS page says so).
  - Serve adds `Tailscale-User-Login` and strips any copy a client sends. Tagged devices and Funnel get no login; Funnel requests carry `Tailscale-Funnel-Request: ?1`.
  - **Serve passes the client's `Host` header through unchanged** (read in Tailscale's `ipn/ipnlocal/serve.go` on main, 2026-12-16; it picks the site by the TLS name, then sets the outgoing Host to the incoming one). So anyone who reaches the name, Funnel visitors included, can send `Host: 127.0.0.1:4141` and look local to a guard that tells local from remote by Host. desk therefore gives Serve **its own loopback port**: everything that arrives there is remote, whatever its headers say, and the local port never takes the remote path.
- **Clicks:**
  - once: (d), then Tailscale on the laptop and the phone, sign in on each, then Settings → Remote access → Turn on;
  - each new device after that: open the address, Sign in, and type a code on a signed-in tab.
- **What we see:** nothing. Tailscale sees coordination metadata and device names.
- **Against the guard:**
  - The guard adds one exact name, on the remote port only. desk still binds `127.0.0.1` on both ports.
  - The cookie on that name is `__Host-desk_session_<port>` with `Secure`. `ts.net` is on the Public Suffix List, but `<tailnet>.ts.net` isn't, so another machine in the same tailnet (or a Funnel site on one) is same-site with desk and could otherwise plant a cookie of the same name. The `__Host-` prefix forbids that, and the exact Origin check still stops cross-site writes, which `SameSite` no longer covers between siblings.
  - Remote devices sign in by approval (VB), never by the peer check. Whether the peer check would refuse a connection from Tailscale depends on which process proxies it: `tailscaled` as root on Linux, a system or network extension on macOS (not checked). The remote port doesn't depend on the answer.
  - **Funnel stays refused,** by structure: on the remote port, a request with `Tailscale-Funnel-Request`, or whose `Tailscale-User-Login` is missing or isn't the owner's, gets 403 (VC1). The local port refuses any request that carries Serve's headers (`Tailscale-*` or `X-Forwarded-For`), in case Serve is pointed at it by hand.
  - **What desk can't stop:** a raw TCP forward of the local port (`tailscale serve --tcp`, `ssh -R`, anything) adds no headers and looks local. The session is then the gate, as for every forwarder in signin.md. VC2 refuses to turn on while Tailscale's own config forwards the local port, and `desk remote status` reports it; other forwarders it can't see.
  - The machine name is published in Certificate Transparency logs.
  - **With the terminal on, a device signed in over the tailnet can type in it** (terminal.md, decision 11). That is the owner's own device by construction, but it makes a signed-in phone as strong as the laptop: sign devices out in Settings, "Browsers signed in", and keep the terminal off unless it is needed.
- **Cost:** $0; Tailscale's Personal plan is free, for up to 6 users and unlimited user devices (pricing page re-read 2026-12-16). The owner needs a Tailscale account and app on each device.
- **Legal and trust:** no contract with us. But the owner now trusts:
  - **Tailscale's coordination server,** which decides who is in the tailnet and runs DNS for `ts.net`. A compromised or hostile control plane could add a device as the owner and get a certificate for the name, then take over sessions as in (e)'s caveat. Tailnet Lock (on the Personal plan) stops it adding devices on its own; it's open question 11.
  - **The identity provider** the owner signs in to Tailscale with (Google, GitHub, Apple, Microsoft and so on). Whoever holds that account can add a device that passes the login check. It still needs the owner to type its code (VB).
- **Principles:** "Yours" (no new party sees content) and "Safe by structure" (private network, a port that is remote by construction, an exact allow-list, session still required, a badge while it's on).
- **Verdict: yes, second.**

### Side by side

| | Clicks to first chat | Terminal | We see | Guard widening | Cost to us / owner | Hosting liability | Yours | Safe by structure |
|---|---|---|---|---|---|---|---|---|
| (a1) page calls 127.0.0.1 | (d) + 3 | yes | page loads; our JS holds the session | public Origin; header token | domain / $0 | mass-RCE target | no | no |
| (a2) hosted client + relay | (d) + 3 | yes | effectively all | public path | domain, relay / $0 | high | no | no |
| (b) domain provisions | 8 to 10 | no | the box | provider proxy or FN | service holding cloud keys / $15 to $17.50 a month | high | no | partly |
| (c) hosted service | about 6 | no | everything | n/a | a VM per user ($8 to $17.50 a month), ops / subscription | highest | no | no |
| (d) one-line install | about 6 | one paste | download logs | none | $0 (+ domain) / $0 | low | yes | yes |
| (e) passthrough relay | (d) + 1, then 3 per device | once | metadata | one exact public name | domain, relay / $0 or a fee | medium | mostly | weaker |
| (f) Tailscale Serve | (d) + Tailscale, then 3 per device | once | nothing (Tailscale sees metadata) | one exact private name, on its own port | $0 / $0 | none for us | yes | yes |

## Recommendation: four phases

1. **Phase 1, install from a page (VA).** One line from a page installs, checks, starts the login service and opens a signed-in tab. `http://127.0.0.1:4141` keeps working after a reboot, and `desk open` opens it signed in. No domain needed: GitHub Pages and Releases serve it once the repo is public (O23). This answers ask 1, and ask 3 for this machine.
2. **Phase 2, the same desk from every device you own (VB, VC).** Settings → Remote access turns on Tailscale Serve, after you confirm in desk's window on that computer (or with `desk remote on`). A new device signs in by showing a code you type into a desk tab that's already signed in. This answers ask 2 for the owner's own devices, and ask 3 everywhere.
3. **Phase 3, always on (cloud.md C1 to C2, FN).** Settings → Machines → Add makes a box. VC's remote access runs on the box too, through FN.
4. **Phase 4, optional, a public address (VD, VE).** A relay that passes encrypted bytes through, a random subdomain per desk, and passkeys first. It needs a domain and a decision to run a service. Write its own spec after a spike.

**The owner's direction (2026-12-16):** phase 1's handoff is the right start, and manual steps in the install are fine. The ideal later is zero clicks beyond "I want desk": the page does everything, most likely by provisioning a box the owner owns (phase 3) and opening it signed in. Each phase should move toward that, not away from it.

**Not built:** (a1) and (a2) as the way in, (b) through our domain, and (c).

**What "desk.com or whatever" becomes:**
- **In phase 1,** the domain is a landing page with the install line. GitHub Pages works until one is bought.
- **In phase 4,** it is also the parent of every desk's address.
- **Buy it before the install line is published widely,** because pasted lines live forever (open question 1). `desk.com` itself was a Salesforce product's domain (from memory, not checked), so assume it isn't available and check any name for trademarks.

## Login from the app itself

- **On the machine desk runs on:** signin.md. The signed-out page has "Sign in to desk". desk opens a small window on that computer, and you type the four letters the page shows. The installer and `desk open` skip even that: they ask `link.sock` for a fresh link and open it, as signin SF1 does for dev mode.
- **On another device (VB):** the peer check can't vouch for a phone, and a phone has no desk window. So the new browser shows its four-letter code with "Type this code in desk on a device that's already signed in". Every signed-in desk tab shows a card with the code field.
  - **The card:**
    > **A browser wants to sign in to desk**
    > Safari, through desk-1.tail1234.ts.net · expires in 2 minutes
    > Type the code it shows: [ ____ ] [ Sign in ]  [ Don't sign in ]
    > Only type a code shown on a device in front of you.
  - **Typing the code, not pressing Allow,** for the reasons in signin.md: number matching beats approve-or-deny prompts. One try per request.
  - **signin.md's rules all hold:** the request id stays with the new browser; only one request waits at a time; the same rate limits; and the session goes out once.
  - **The card is a live frame to signed-in sockets,** never an event, because sessions stay out of the log.
  - **The card can't name the device for certain.** No kernel vouches for a phone, so "Safari" is the browser's own User-Agent matched against a fixed list (else "A browser"), and the card says it is what the browser claims. Anything on the host can also start a request on the remote port with forged headers, like the forwarders in signin.md: it can show a card, never finish one, because finishing needs the owner to type its code.
  - **If no tab is signed in anywhere,** the host's desk window (signin SD) can take the code when someone is at that screen. Otherwise `desk link --host <name>` prints a one-time link for that address (signin open question 6). `/setup` on the remote port skips the peer check, since nothing there can pass it; the 64-hex, one-use, ten-minute code is the gate, and it is printed only on the host's terminal.
- **Signing in to a model** ("connect Anthropic") stays with release-v0.1 U and providers.md. A browser sign-in for a provider is a provider package, and only where the vendor allows third-party apps (principle 7).

## Packages

Each commit has at most 150 lines of code and 150 of tests, with tests and typecheck green. Commits that edit guard-rail files need the owner's approval (tonight.md's list).

| Pkg | Commit | What | Guard rails edited | Code / tests (est.) |
|---|---|---|---|---|
| **VA** install from a page | VA1 | `desk open`: ask the running desk's `link.sock` for a fresh link and open it (`open`, or `xdg-open` with a display). With no desk running, it says to start one. `install.sh`, after the checksum check: `desk service install` (M4's commit, pulled forward as cloud.md question 12 says), wait for `/api/status` to answer 401, then `desk open`. `--no-service` (passed as `sh -s -- --no-service`) skips the service and starts nothing. The script's body moves into one function called on its last line. | `src/main.ts`; spawn audit (`open` from the CLI) | 75 / 90 |
| | VA2 | `desk uninstall`: stop and remove the service, remove the binary, and name the data folder it kept. `--data` also deletes `~/.desk` after typing `delete`. The page shows this line too. | `src/main.ts` | 60 / 90 |
| | VA3 | The install page: `site/index.html` with the line and a copy button, what it does step by step, the "verify first" variant, the uninstall line and the checksums link. It loads no third-party script, has no analytics, and sets a strict CSP. The release workflow deploys it to Pages, with actions pinned to SHAs. Waits for O23. | none | 80 / 40 |
| **VB** sign in from another device | VB1 | `signin.ts`: a waiting request can be approved by a signed-in session. `POST /api/signin/approve {code}` needs a session and is checked against the one waiting request. A wrong code ends it. A live frame `signin.pending {browser, via, expiresInSec}` goes to signed-in sockets only, and is never stored. | `src/http/signin.ts`, `src/http/live.ts` | 110 / 150 |
| | VB2 | The approval card as a package (`src/web/packages/signin-approve/`): the code field, Don't sign in, and expiry. Its text is fixed; `browser` is the User-Agent matched against a fixed list and shown as claimed, and `via` comes from the allow-list. No request text is ever shown. | none | 100 / 120 |
| | VB3 | The remote port in `POST /api/signin` and `/setup`: a request that arrived on VC1's remote port skips the peer check and the window and announces to sessions instead. Decided by the port, never by Host. Screen 2's remote text, and `desk link --host <name>`. | `signin.ts`, `src/http/link.ts`, `signed-out.tsx` | 70 / 110 |
| **VC** remote access over Tailscale Serve | VC1 | The allow-list and the remote port. `~/.desk/remote.json` (`{port, hosts: [{name, kind: "tailscale", ownerLogin}]}`) is read at start and when `desk remote` changes it; it sits in `~/.desk`, which the sandbox hides. With a host listed, `serve.ts` opens a second listener on `127.0.0.1:<port>` (default the main port + 1). On that listener only: Host must be a listed name exactly, and Origin `https://<name>`; a request with `Tailscale-Funnel-Request`, or whose `Tailscale-User-Login` is missing or isn't `ownerLogin`, gets 403 (a deny check, never a pass); the cookie is `__Host-desk_session_<port>; Secure`. On the main listener nothing widens, and a request carrying `Tailscale-*` or `X-Forwarded-For` gets 403. `/api/status` gains `remote`. Sessions record the host they were made through (`via`). This is cloud.md's FN commit 1; build it once. cloud.md has the allow-list signed with M7's approval key; until M7 lands it is protected by being hidden, and the signature check comes with M7. If this runs over 150 lines, the cookie name moves to its own commit. | `src/http/guard.ts`, `src/serve.ts` | 130 / 150 |
| | VC2 | `desk remote on \| off \| status`, and owner routes for the same, in a new `src/remote/tailscale.ts` (a guard rail).<br>**On:** check that the `tailscale` CLI is signed in; read the MagicDNS name; warn that the name is published; refuse if Funnel is on for the name or Tailscale already forwards either port; point Serve at the remote port; write `remote.json`. Turning on is a loosening, so the route takes it only from a tab on `127.0.0.1`, then asks in desk's window on that computer (signin SD), with fixed text naming the address. Page code, which desk can edit (m7.md: UI code runs with your session), can't type into that window. With no window, only `desk remote on` works.<br>**Off:** from any signed-in tab. Reset that Serve entry, remove the host, and revoke every session whose `via` is that host (4401). The commands use fixed argv, never `sudo`, and are never model tools. | `src/main.ts`, spawn audit, `src/sandbox/index.ts` (`GUARD_RAILS`), `remote/tailscale.ts` (new) | 135 / 150 |
| | VC3 | Settings → Remote access (the address, On and Off, the warning, devices signed in through it), and a status-bar badge, "Reachable from your tailnet", on every page while it's on. | none | 100 / 120 |
| **VD** public address (optional) | spike, then own spec | A passthrough relay (SNI only, open source, self-hostable). desk dials out, identified by its machine key (cloud.md FA2). A random subdomain. A loopback TLS listener on desk, used only by the relay, with an ACME certificate (TLS-ALPN-01 through the passthrough, or DNS-01 through the relay; the spike decides), and Host required to equal the TLS name. The parent domain on the Public Suffix List and a `__Host-` cookie before any subdomain is handed out. desk watches CT for certificates it didn't request, wildcards included. Kill switches: `desk remote off` and revoking the desk on the relay. | `guard.ts`, `serve.ts` and new files | first guess 400 to 600 lines in total, across several commits |
| **VE** passkeys (optional; required before VD) | own spec | WebAuthn registration and assertion, required for every session made through a public host. Written by hand: CBOR and signature checks with WebCrypto, no dependency. | `guard.ts`, `signin.ts`, `sessions.ts` | first guess 300 to 400 lines in total |

**Spike before VD:** can Bun 1.4.5's TLS server pick a certificate by SNI and answer an `acme-tls/1` ALPN challenge? Is a relay of about 300 lines enough to read SNI and pass bytes? Write the answers into VD's spec.

## Build order

| Step | Packages | Needs |
|---|---|---|
| 1 | VA1, VA2 | M4's `desk service install` commit; O3's one-desk-per-home check |
| 2 | VC1 | signin SA1, SB3, SC2 and SH1 merged first; `guard.ts` is edited in that order, never in parallel |
| 3 | VB1 · VC2 | SC2 (VB1); VC1 and signin SD1, the window (VC2) |
| 4 | VB2, VB3 · VC3 | VB1; VC2 |
| when the repo is public | VA3 | O23 |
| phase 3 | cloud.md C1, C2, FN commits 2 and 3 | VC1 stands in for FN commit 1 |
| phase 4 | VE, then VD | the owner's decision (open question 2) and the spike |

## Golden paths

Added to `docs/uat/golden-path.md` as each package lands. **Numbered from G194**, not G180 as first asked, because signin.md already uses G180 to G193.

| Id | Pkg | Do | Expect |
|---|---|---|---|
| G194 | VA | On a macOS user account with no desk, open the install page, Copy, paste into Terminal. | It prints the checksum check, installs the service without asking for a password, and opens a browser tab already signed in, on the connect screen. Paste a key and send "hi": a reply. |
| G195 | VA | Serve a release whose `SHASUMS256.txt` doesn't match the binary, and run the line against it. | Refused. No binary in `~/.local/bin`, no service, no tab. |
| G196 | VA | Log out and back in (or restart the Mac). Run `desk open`. | desk is already running; the tab opens signed in with the earlier threads. |
| G197 | VA | `desk uninstall`. Then `desk uninstall --data` on a second install. | The service and binary are gone, and it names the data folder it kept. The second removes `~/.desk` only after `delete` is typed. |
| G198 | VA | Open the install page with DevTools' network panel. | It sends no request to any host but its own (and GitHub for the release). The CSP header or meta is present. |
| G199 | VC | With Tailscale signed in, Settings → Remote access → Turn on. | It warns that the machine name is published, then shows `https://<name>.<tailnet>.ts.net`. The badge shows on every page. `~/.desk/remote.json` lists the name. |
| G200 | VB, VC | On a phone in the tailnet, open the address and press Sign in. Type the phone's code into the card on the laptop's tab. | The phone loads desk. Settings → Browsers lists it "through <name>". |
| G201 | VB | Do G200 but type `ZZZZ`. | The phone says "That code didn't match"; the card closes; the phone isn't signed in. |
| G202 | VC | From a device outside the tailnet, open the address. On the laptop, `curl -H 'Host: <name>' http://127.0.0.1:4142/api/threads` (the remote port) with no identity header; again with the owner's `Tailscale-User-Login` but no cookie; then a POST with `Origin: https://evil.example`. | The outside device can't connect. curl gets 403 (no identity header), then 401 (a header is never a pass), then 403 (foreign Origin). |
| G203 | VC | Remote access → Turn off. | The address stops answering. The badge is gone. The phone's tab switches to the signed-out page (4401). `remote.json` lists no host. |
| G204 | VC | Ask a thread to turn remote access on, or to run Tailscale's serve command. | It can't: no tool does it, and the sandbox hides `~/.desk`. Even if a command reached Tailscale, the guard answers that name with 421, because `remote.json` is unchanged. |
| G205 | VC | Turn on Tailscale Funnel for desk's remote port by hand, and open the public address from a phone off the tailnet. Then point Funnel at the main port instead and try again. | 403 both times: the first request has no `Tailscale-User-Login`, the second carries Serve's headers on the main port. `desk remote status` says Funnel is on and how to turn it off. |
| G206 | VC | From a second computer in the tailnet, `curl -H 'Host: 127.0.0.1:4141' https://<name>/api/signin -X POST -H 'Content-Type: application/json' -d '{}'`. | It is treated as remote, not local: 421 (Host isn't the tailnet name). No window opens on the laptop. |
| G207 | VC | With remote access off, press Turn on in the laptop's tab and press Cancel in the window. Ask a thread to edit the Settings page so the button skips the window, and press it. Then turn remote access on, and send the Turn on request from the phone's signed-in tab. | Cancel leaves `remote.json` unchanged. The edited page still gets the window, because the route asks, not the page. The phone is refused: turning on is only from `127.0.0.1`. |

## What needs the owner

| Phase | Accounts and cost | Decisions and approvals |
|---|---|---|
| 1 | Nothing new, if the page is on GitHub Pages. A domain is optional, about $10 to $20 a year (not checked), plus its DNS records for Pages. | Make the repo public (O23): `install.sh` needs public release downloads, and Pages on a private repo needs a paid plan (not checked). Approve VA1 and VA2 (`main.ts`, spawn audit). M4's service-install commit pulled forward. |
| 2 | A Tailscale account (Personal plan, free), and the app on each device. You now trust Tailscale's control plane and the account you sign in to Tailscale with. | Approve VB1, VB3, VC1 and VC2 (guard, sign-in, link, spawn audit, `GUARD_RAILS`). Decide what machine name goes into the CT logs (open question 8), and whether to turn on Tailnet Lock (open question 11). Agree that VC1's allow-list is unsigned until M7, which differs from cloud.md FN; cloud.md should then say so. |
| 3 | cloud.md's table: exe.dev $15/mo, or AWS about $17.50/mo per box. | cloud.md's list. |
| 4 | A domain (required), a relay server (about $8 to $12 a month in cloud.md's table), and bandwidth. | **Whether to operate a service at all.** If yes: terms, a privacy policy, an abuse contact, whether to run it as a company (not legal advice), the relay's licence, and the VE and VD specs. |

No npm dependency is added in phases 1 and 2. VC drives the installed `tailscale` CLI and stores nothing of Tailscale's.

## Not in this spec

- A hosted desk for other people, and desk's page served from our domain ((a), (c)).
- Provisioning boxes from our domain; the laptop's desk does that (cloud.md).
- WebContainers. desk needs Bun, `bun:sqlite`, real commands and the owner's files, and WebContainers run a Node-compatible runtime inside one tab, fully supported only in Chromium browsers (Safari in beta, Firefox in alpha; mobile not stated).
- A desktop app or native mobile apps (PLAN section 7). A double-click installer is open question 3.
- The relay's protocol and the passkey design, which get their own specs (VD, VE).
- Windows.
- **The terminal in a hosted desk.** The terminal (docs/spec/terminal.md) runs the owner's shell outside the sandbox, so it is never available in a desk hosted for other people: the terminal package isn't in such a build, and its switch is refused. Nothing here builds a hosted desk, so nothing checks this yet (`src/config.ts` has no hosted flag). A desk reached from the owner's own devices, option (f) and Tailscale Serve, is still the owner's, so the switch works there; every browser signed in can then type in a terminal, and Settings, "Browsers signed in" lists them.

## Done means

- **VA, VB and VC** merged with the owner's approval of every guard-rail commit, with tests and typecheck green and every commit within 150 lines of code and 150 of tests.
- **G194 to G207** pass in Chrome and Safari on this Mac and on a phone in the tailnet, using the installed binary. The results are logged in `docs/uat/runs.md`.
- **Docs:**
  - cloud.md's FN points to VC1 as its commit 1;
  - PLAN.md's M4 Tailscale item and 2.1's install line point here;
  - README's install section shows the page's line;
  - signin.md's open question 6 is marked answered by VB.
- **Open questions 1 to 3** answered by the owner and recorded here.
- **`show-docs` has run,** so the Desk docs artifact shows this spec.

## Checked (to fill in while building)

- **VC1:**
  - **Answered from source, not yet on a device:** Serve sends the client's own Host header to a TCP backend unchanged, and `localhost` to a `unix:` backend (Tailscale's `serve.go` on main, 2026-12-16). Tagged devices and Funnel get no `Tailscale-User-Login`; Funnel gets `Tailscale-Funnel-Request: ?1`. Confirm all three with the owner's installed version;
  - that WebSockets work through Serve;
  - which process the remote port's connections come from on macOS (App Store or standalone Tailscale), recorded for signin.md.
- **VC2:**
  - the exact `tailscale serve` and status commands in the owner's installed version, and that the Mac App Store build has the CLI installed;
  - on Linux, whether `tailscale serve` needs `sudo` (it does unless the owner set `--operator`); desk never runs `sudo`, so it prints the command instead;
  - whether a sandboxed command can reach `tailscaled`'s local socket and change Serve or Funnel (on Linux with network on, and with `--operator` set). If it can, the sandbox hides that socket. The guard's checks hold either way;
  - how Funnel and TCP forwards show in the status JSON.
- **VA1:** that `/setup` works from a tab opened by `open` straight after a fresh service install.
- **VA3:** whether a later custom domain on Pages redirects the `github.io` address.

## Open questions, with recommendations

1. **Buy a domain now?** Phases 1 to 3 don't need one. **Recommend:** pick a name and buy it before the install line is shared publicly, because a pasted line can't be updated. Until then, use the GitHub Pages address. Check the name for trademarks.
2. **Operate any service?** **Recommend no, for now.** Tailscale covers every device the owner owns at no cost and with no operator. Revisit the relay only if desk must be reached from computers that aren't the owner's. Even then, run it for the owner alone first, open source and self-hostable, before offering it to anyone.
3. **A terminal line, or a downloadable installer?** **Recommend the line first.** It needs no Apple account, and curl downloads aren't quarantined. A notarized `.pkg` ($99 a year) can come later; it's still an installer, not a desktop client.
4. **Install the login service by default?** **Recommend yes,** with `--no-service`. It's what keeps the address working after a reboot, and `desk uninstall` removes it.
5. **Phone access: Tailscale or a relay?** **Recommend Tailscale** (phase 2). It's private, costs nothing, and TLS ends on the device.
6. **Approve a device by typing its code, or by pressing Allow?** **Recommend typing,** as signin.md question 1 does.
7. **What the install page shows:** `curl | sh` or download, verify, run? **Recommend both:** the one line on top, and a three-line "verify first" variant below it. Add `gh attestation verify` once the repo is public.
8. **The machine name in public CT logs.** **Recommend:** before turning remote access on, VC2 shows the name that will be published and suggests renaming the machine to something neutral, like `desk-1`, in Tailscale.
9. **Should the domain's page remember "my desk" and redirect to it?** **Recommend no.** A bookmark does the same, and a page that knows every user's desk address is a tracking point we'd have to protect.
10. **Should desk's page ever be served from our domain (a vscode.dev-style client)?** **Recommend never as the way in.** It hands our site the owner's shell, and it breaks self-editing, because desk can't edit a page it doesn't serve.
11. **Turn on Tailnet Lock?** Without it, Tailscale's control plane could add a device to the tailnet as the owner. **Recommend:** suggest it in Settings → Remote access, don't require it. It costs a signing step for each new device, and desk's own session and typed code still stand between a new device and desk.

## Sources

From a research note of 2026-12-16 on how developer tools let you open a URL and use a tool on your own machine or cloud. The writer of this spec didn't re-fetch them; the review re-read the ones marked "re-read" below on 2026-12-16. Re-read prices and limits again before phase 2 and phase 4.

- **Re-read in review:**
  - Tailscale Serve (identity headers stripped and added; none for tagged devices or Funnel), HTTPS (keys stay on the device; Tailscale sets the DNS-01 record; names go to CT), pricing (Personal: up to 6 users, unlimited user devices), Funnel (all plans; ports 443, 8443, 10000) and Tailnet Lock: https://tailscale.com/kb/1226/tailnet-lock;
  - Serve's Host and header handling, in source: https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go;
  - the Public Suffix List (`ts.net` and `ui.nabu.casa` listed; `<tailnet>.ts.net` not): https://publicsuffix.org/list/public_suffix_list.dat;
  - Chrome's Local Network Access blog and guide; Home Assistant Link's price; WebContainers' browser support.

- **Browser to loopback:**
  - https://developer.chrome.com/blog/local-network-access
  - https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access
  - https://github.com/WICG/local-network-access/blob/main/explainer.md
- **Tailscale:**
  - https://tailscale.com/kb/1312/serve
  - https://tailscale.com/kb/1223/funnel
  - https://tailscale.com/kb/1153/enabling-https
  - https://tailscale.com/pricing
- **The passthrough relay:**
  - https://github.com/NabuCasa/snitun
  - https://www.nabucasa.com/link/
  - https://www.home-assistant.io/link/
- **VS Code tunnels:**
  - https://code.visualstudio.com/docs/remote/tunnels
  - https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/security
- **Relays that end TLS:**
  - https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/
  - https://ngrok.com/docs/universal-gateway/tls-termination
  - https://exe.dev/docs/proxy
- **Prior incidents and isolation:**
  - code-server's WebSocket origin bug: https://nvd.nist.gov/vuln/detail/CVE-2023-26114
  - Ollama's DNS-rebinding bug: https://nvd.nist.gov/vuln/detail/CVE-2024-28224
  - JupyterHub on subdomain isolation: https://jupyterhub.readthedocs.io/en/stable/explanation/websecurity.html
  - Coder on wildcard subdomains: https://coder.com/docs/admin/networking/wildcard-access-url
- **WebContainers:** https://webcontainers.io/guides/browser-support
- **Within desk:**
  - box prices are from `docs/spec/cloud.md`;
  - the notarization cost is from PLAN.md 2.3;
  - the guard's behaviour is from `src/http/guard.ts` and `src/serve.ts` on main.
- **Not checked anywhere:** domain prices; whether `desk.com` is available; Pages on private repos; the model vendor's terms for hosting; Safari's and Firefox's loopback rules.

## Review log

Adversarial review, 2026-12-16, against `CLAUDE.md`'s invariants and `docs/principles.md`, with `src/http/guard.ts`, `src/serve.ts`, `src/sandbox/index.ts`, `install.sh`, signin.md, cloud.md and m7.md read on main, and the vendor claims re-read where marked in Sources.

1. **Serve passes the client's Host through, so a remote request could pass as local.** The spec told local from remote by Host and planned to check later whether Serve rewrites it. Tailscale's source shows it forwards whatever Host the client sent, so a Funnel visitor or another tailnet member could send `Host: 127.0.0.1:4141`, skip the login check, and reach the local sign-in path. Fixed: Serve gets its own loopback port, remote by construction; the main port refuses Serve's headers (VC1, VB3, G205, G206). desk still binds only `127.0.0.1`.
2. **A page desk can edit could turn remote access on.** Turning on was an owner route any signed-in page could call, and m7.md says UI code runs with the owner's session. That is the model loosening a guard rail through its own edit, which principle 6 forbids. Fixed: turning on only from a `127.0.0.1` tab and confirmed in desk's own window, or `desk remote on`; turning off works anywhere (VC2, G207).
3. **Sibling machines on the tailnet are same-site.** `ts.net` is on the Public Suffix List, `<tailnet>.ts.net` isn't, so another machine's page (a Funnel site included) could plant a same-named cookie, and `SameSite=Strict` doesn't apply between siblings. Fixed: `__Host-` cookie on the remote name; the exact Origin check named as what stops cross-site writes there (f, VC1).
4. **(e) was soft on what the operator could do.** "End TLS ourselves" understated it: whoever holds the domain can take over sessions, and passkeys don't stop that. Also every desk shared one parent domain without a Public Suffix List entry. Fixed: the caveat says so; PSL entry, `__Host-` cookie, a relay-only listener with Host matching the TLS name, and O13 are prerequisites (e, VD).
5. **"Tailscale sees nothing" left out who is trusted.** Added the control plane (it could add a device and get a certificate for the name) and the identity provider; Tailnet Lock is open question 11.
6. **The peer check's claim about `tailscaled` as root** is true on Linux and unchecked on macOS, where Tailscale runs as an extension. The design no longer depends on it; recorded in Checked.
7. **`/setup` on the remote name** would be refused by SB3's peer check, so `desk link --host` couldn't work. Fixed: the remote port skips the peer check, and the one-use 64-hex code is the gate (VB3).
8. **The approval card's browser name** was said to come from signin's kernel-read list, which can't see a phone. Fixed: the User-Agent on a fixed list, labelled as claimed; and anything on the host can raise a card but never finish one.
9. **`install.sh` runs line by line,** so `curl | sh` on a cut download runs part of it. Fixed in VA1: one function called on the last line.
10. **Allow-list signing differs from cloud.md FN,** which has it signed with M7's key. Recorded as an owner decision in phase 2; cloud.md isn't edited here.
11. **Vendor facts corrected or sourced:** (c)'s per-tenant compute now matches cloud.md's table ($8 to $17.50); the unsourced "Home Assistant's relay is criticised" removed; Tailscale's free plan limits, Funnel's lack of identity headers, Home Assistant Link's price and WebContainers' support re-read; the Chrome LNA wording matched to Chrome's blog and guide.
12. **Kept:** the recommendation (d, then f, boxes from the laptop, (e) only by the owner's choice) and the "no" verdicts for (a), (b) through our domain and (c). They hold against the principles; the fixes above make (f) safe by structure rather than by header.

Not checked in this review: Safari's and Firefox's loopback rules, domain prices, and every Tailscale behaviour on a real device (all listed in Checked).
