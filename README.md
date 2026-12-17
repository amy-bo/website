# amybo.org

The website of [AMYBO](https://amybo.org), a not-for-profit community making protein from air with hydrogen-oxidising bacteria and open source bioreactors: Sustainable Protein for All.

Built with [Astro](https://astro.build) and [Starlight](https://starlight.astro.build), hosted on [Cloudflare Pages](https://pages.cloudflare.com). Event registration uses [Events&I](https://github.com/andeyePro/eventsandeye) (beta), andeye's open source registration system on Pages Functions and D1; a copy lives in `eventsandeye/`.

## Credits

- **Design and structure:** Amy Andrews, whose 2025 Astro redesign (originally [myndrws/amybo](https://github.com/myndrws/amybo)) is the base of this repository, with its full history.
- **Text:** the site's own pages are written by Martin Currie with Claude; the pages marked `source: hugo` are carried over verbatim from the previous Hugo/Docsy site ([amy-bo/pages](https://github.com/amy-bo/pages), private until it is archived), whose contributors are credited in LICENSE-CONTENT.md.
- **Homepage photo:** [Ozark Drones](https://unsplash.com/@ozarkdrones?utm_content=creditCopyText&utm_medium=referral&utm_source=unsplash) on [Unsplash](https://unsplash.com/photos/birds-eye-view-photo-of-trees-jeV-LUEyJoE?utm_content=creditCopyText&utm_medium=referral&utm_source=unsplash), edited.

Every page's frontmatter records where its text came from (`source: amy | hugo | new`). [REVIEW.md](REVIEW.md) lists every page with its source and confirms each old Hugo URL still works.

## Working on the site

Requires Node.js 22 or later (`.nvmrc`). A project-local Node 22 is also installed as a dev dependency, so `npm run` scripts use it even where the system Node is older.

```sh
npm install
npm run dev          # http://localhost:4321
npm run build        # static site into dist/ (needs PUBLIC_TURNSTILE_SITE_KEY)
npm run build:test   # same, with Cloudflare's Turnstile test key, for local testing
npm run check        # astro check + type-check of the Workers code: functions/ (and src/links/ through it), eventsandeye/src and eventsandeye/worker
npm run review       # regenerate REVIEW.md (after a build)
npm run test:a11y    # axe-core accessibility scan of dist/ (after a build)
npm run test:e2e     # full registration flow against a local D1 database (after build:test)
npm run test:forum   # the build-time forum feed (src/lib/forum.mjs): live path with a fixture, fallback paths
npm run test:unit    # unit tests: the forum feed, Events&I markdown, and the amy.bo Worker
npm run test:links   # link pages end to end against a local D1 database (after build:test)
node scripts/og.mjs  # regenerate the Open Graph images after changing the logo or event title
```

Pages live in `src/content/docs/`; the file path is the URL. Images go next to the page that uses them, or in `src/assets/photos/` (AMYBO's own photos, with their sources listed there). See the [contribution guidelines](https://amybo.org/collaborate/contribute/).

```
src/content/docs/        pages: Amy's section pages, projects/ (electroPioreactor, CARMA Hub, PioFlo, other hardware,
                         past projects), sustainable-protein/, experiments/, collaborate/, events/, about, contact, privacy, 404
src/content/talks/       talks for event pages (one markdown file per talk)
src/components/          Amy's Hero and Header overrides, footer, click-to-play YouTube embed, talks list, forum feed
src/links/               link pages (amy.bo/~name): model, renderer, icons, API, editor
src/lib/forum.mjs        fetches forum.amybo.org/latest.json at build time; FORUM_FEED=off skips it, FORUM_FIXTURE=<file> stands in for the forum
src/assets/photos/       AMYBO photos from amy-bo/electroPioreactor (CC BY-SA 4.0), resized by Astro at build time
scripts/                 og.mjs (Open Graph images), review.mjs (REVIEW.md), a11y.mjs (axe-core scan)
public/                  robots.txt, og.png and og-event.jpg, _redirects
eventsandeye/            Events&I registration system (AGPL-3.0): server code, admin page, cron worker, schema, tests, Astro components
functions/               one-line Cloudflare Pages Functions wrappers that route to Events&I
seed/                    the 13 November 2026 event, its sessions and first joining instructions
workers/cron/            wrangler config for the Events&I cron worker
workers/amy-bo/          the amy.bo Worker: short links, and /~name and /links from the Pages project
db/links/                link-page D1 schema and seeds, run on every deploy
tests/                   forum feed unit tests and the link-page end-to-end test
public/_redirects        every old Hugo /docs/ URL, redirected to its new home under /projects/, /sustainable-protein/, /collaborate/ or /about/
migration/hugo-map.json  every Hugo file and where it went
```

## Events and registration

The 13 November 2026 get-together page is `src/content/docs/events/2026-11-13-london.mdx`.

**Adding talks.** Copy `src/content/talks/_example.md` to a new file, fill in the title, speaker, affiliation, bio and optionally a headshot (put the image in `src/content/talks/headshots/`), and set `published: true`. Until at least one talk is published, the page shows "Programme to be announced".

**How registration works** is described in the [Events&I README](eventsandeye/README.md): double opt-in, holds, waiting lists that only move when an admin clicks **Promote**, self-service changes, calendar invitations and host lists. For this event:

- **Places:** 20 in person (remote unlimited), and 10 on each lab tour. The main registration deadline is 6 November, 12 noon; each tour can be booked or changed until it starts, while places remain. Change any of these on the admin page.
- **Sessions:** 10:30 and 11:15 lab tours (optional, booked separately), 12:00 and 14:30 talks (in person and on Google Meet), 17:30 dinner (opt-in, 10 places, then a waiting list). Add the two Meet links, hosts and final times on the admin page under **Sessions**; people whose calendar entries change get an update automatically, and nobody else is emailed.
- **Calendars:** in-person attendees get one entry for their day, remote attendees one per online talk session, each with reminders and add-to-calendar links.
- **Hosts:** a session with a host email gets the attendee list whenever it changes (names, plus emails of people who opted in to share them).

**The automatic emails** are: confirm your email; a reminder with joining instructions for anyone who registers twice; joining instructions with calendar invitations on confirmation or promotion; calendar updates only when someone's entries change; cancellation confirmation; notifications to the organisers' mailbox (`NOTIFY_EMAIL` in `wrangler.toml`); host lists. Editing a page or saving new joining instructions never emails anyone.

**Admin page:** [amybo.org/admin/rsvps](https://amybo.org/admin/rsvps/), behind Cloudflare Access. It shows counts and every registration, and lets you:

- change the in-person maximum, registration deadline and assumed travel time
- edit sessions: times, location, Google Meet links, hosts, capacities and tour booking deadlines
- promote people from waiting lists, or remove spam
- download a CSV, or copy a BCC list for sending from Gmail (always paste into BCC, never To or CC)
- save a new version of the joining instructions, which new registrants then receive
- email all confirmed registrants, or a filtered group (in person or remote, a tour, people on an older joining-instructions version), now or at a scheduled time, and cancel a scheduled email
- download the **sent log** as markdown: every joining-instructions version, who has which version, the sessions, and every message sent

**Updating joining instructions without spamming anyone.** Download the sent log and ask Claude to draft the next version plus a short "what's changed" message. Save the new version, then send the "what's changed" message to *people on an older version*, ticking *counts as joining instructions version N*. Everyone ends up with everything, and nobody gets the same information twice.

**Data retention.** A scheduled job deletes the event's registrations, their email records and host lists 30 days after the event ends. See the [privacy notice](https://amybo.org/privacy/).

## Link pages (amy.bo/~name)

Link-in-bio pages for AMYBO volunteers and supporters, and AMYBO's own at amy.bo/links. Each page is a plain-text twisty list with a purely graphical map of the same links beside it (above it on phones). The map is laid out once on the server and drawn as static SVG; links on it work without any script, and only opening a group (or tapping the map on a phone) loads `public/link-assets/graph.js`, which grows the group's items out of it with CSS transitions. Hovering an item in either lights up its counterpart, in CSS alone. Volunteers get a diary with highlights; supporters a "How I support" note.

- **Code:** `src/links/` (model, renderer, icons, API, editor), routes in `functions/[page]/` (`/~name`), `functions/links/` (`/links`), `functions/api/links/` and `functions/admin/links/`, the editor at `src/pages/links/edit/`. `public/_routes.json` limits Functions to the paths that need them; keep it in step with `functions/`.
- **Data:** D1 tables `lp_*` and `link_events` (`db/links/`). Clicks and views store only the page, the link and the time.
- **People:** by invitation from `/admin/links/` (behind Cloudflare Access). They sign in with an emailed single-use link; no passwords.
- **Images:** uploads go to the R2 bucket `amybo-links` (EU). The deploy binds it as `LINKS_BUCKET` only if it exists, so uploads stay off until it is created.
- **amy.bo:** the `amybo-redirects` Worker in `workers/amy-bo/` keeps the short links and serves `/~name` and `/links` from the Pages project under the amy.bo address. The deploy workflow deploys it once the repository variable `DEPLOY_AMYBO_WORKER` is `true` (the API token then also needs Workers Routes edit on the amy.bo zone). Until then, edit the Worker in the Cloudflare dashboard by pasting `workers/amy-bo/index.js`.
- **Tests:** `npm run build:test && npm run test:links` (pages, clicks, invitations, sign-in, editing, diary, security checks and accessibility), and `node --test workers/amy-bo/index.test.mjs`.

## Live lecture questions (amybo.org/glasgow)

Students open [amybo.org/glasgow](https://amybo.org/glasgow) (or amy.bo/glasgow) on their phones; the page shows whichever question the presenter's slide has opened and checks for a change every couple of seconds. Answers are anonymous (a random device id kept in the phone's browser), one per device per question, changeable while the question is open.

- **Questions** are added and edited from the slides with no deploy: `PUT /questions/<id>` (or `POST /questions` with the id in the body) and `DELETE /questions/<id>`, with the presenter token. They live in D1 (`glasgow_qdefs`); `src/glasgow/sets.ts` only seeds a set the first time it is used, and holds each lecture's title and dates. Seed questions are one set per lecture, with number questions (range, step, linear or log scale, bins for the slide's histogram) and short text questions (one answer per phone, or `multiple` for a word cloud: many answers each, counted in `words`), and choice questions (2 to 8 labelled options, one tap each on the phone; results give `counts` per option). To add a lecture, add a set and point `ACTIVE_SET` at it.
- **API** (`functions/api/glasgow/`, open to any origin so a slide opened from a file can use it): `GET state`, `GET results?q=`, `POST answer {q, value, device}`, and, with the `X-Presenter-Token` header, `POST current {q}` (or `{q: null}`) and `POST hide {q, id, hidden}` to take a text off the results.
- **More question types** (29 Nov): **order** (`{"type":"order","prompt","items":[3–7 texts],"correct":[indices or items]}`; the phone shuffles the items, the student drags or uses ↑/↓ and sends `value: [item indices, top first]`; `/results` gives `answers [{id, order, at, team}]`, `meanRank` per item and `ranking`), **tap** (`{"type":"tap","prompt","image":"/api/glasgow/image/…","alt","regions":[{"id":"A","label","color":"#rrggbb","rect":[x,y,w,h]} or {"points":[[x,y],…]}], "correct":"A"}`, 2–6 regions in 0–1 picture coordinates, ids and colours defaulted; the phone shows the coloured lettered buttons at once and adds the tappable picture when it loads; `value` is the region id; results like a choice plus `regions` and `picks[].region`), and a **scale** on number questions (`"scale": {"min":1,"max":5,"labels":["left","right"]}`, stored as `display: "scale"`; buttons for up to 11 whole numbers, else a labelled slider; results are number `values`). `correct` is never in `/state`: only `/results` with the presenter token shows it, with `scores` (order: Kendall tau distance, closest first, earliest on ties) or `picks[].correct` and `winner`.
- **The lecture's name** on the phones' header: `POST /lecture {"lecture": "Ethics"}` (presenter; `null` goes back to the set's logo), sent by each deck when it opens; `/state` gives it as `lecture`. On a tap question with its picture loaded, the lettered buttons sit beside the picture, each joined to its part by a line in its colour and its own dash pattern, and each part carries its letter (never colour alone).
- **Re-asks** ("before and after"): `PUT /questions/<new> {"reaskOf": "<id>"}` copies the original (anything else sent overrides; the type must match). `GET /results?q=<new>&compare=1` returns `before`, `after`, `perPhone` (`both`, `changed`, `same`, `onlyBefore`, `onlyAfter`, `changes [{from, to, changed, team}]`, `moves[from][to]` for choices; never a device id) and `teams [{team, before, after}]`. When the original survives only as restored frozen totals, `beforeRestored: true`, `perPhone: null` and `perPhoneNote` says why.
- **Pictures** for tap questions: `POST /image` with the presenter token and the picture as the body (PNG, JPEG, WebP or GIF, 1.5 MB at most, checked by its first bytes) returns `{url: "/api/glasgow/image/<random>.png"}`; `GET` serves it (cached a year), `DELETE` removes it. Kept in D1 (`glasgow_images`), not the link pages' R2 bucket, whose sweep deletes anything no link page uses. A static file under `public/glasgow/` works as `image` too. They are the presenter's slides, nothing about the audience, so they have no delete date.
- **Hands up and questions** (`src/glasgow/audience.ts`), always on the page whatever the poll: `POST hand {device, up}` (re-sent every minute while up; a hand not re-sent for 3 minutes counts as down) and `POST question {device, text}` (up to 500 characters, any number, one a second per phone, no word filter: a record for the presenter). With the token: `GET audience` (hands up and every question with the slide it came in on), `POST slide {n, key}`, `POST question/answered {id, answered}`, `POST hands/clear`, and `POST clear` (`{q}` deletes that question's answers; `{all: true}` deletes every answer, lowers every hand and empties the questions list, keeping the questions and hand events in the record).
- **Presenter token:** a secret `GLASGOW_PRESENTER_TOKEN` on the Cloudflare Pages project (Settings, Variables and Secrets, Production), never in the repo. Pages picks it up on the next deployment. Without it nobody can switch questions.
- **Data:** three `glasgow_` tables in the registrations database, created by the API on first use (`src/glasgow/db.ts`). Answers are deleted after the set's `deleteAfter` (30 days after the lecture) by the cron Worker (`workers/cron/index.ts`, which runs Events&I's jobs and then this). Rate limits: 12 answers a minute per device, 120 per address, counted against a keyed hash of the address that is cleared within the hour.
- **Tests:** `node --test tests/glasgow.test.mjs`, and `npm run build:test && npm run test:glasgow` against a local database.

## Remote access to electroPioreactors (amybo.org/remote)

People apply at [amybo.org/remote](https://amybo.org/remote/) (amy.bo/remote redirects there); an admin assigns them to an experiment at [amybo.org/admin/remote](https://amybo.org/admin/remote/); and only the people assigned to an experiment can then sign in to its Pi. This site never logs anyone in to a Pi: each Pi runs a **Cloudflare Tunnel** (no inbound ports) at its own hostname, for example `remote-glasgow.amybo.org`, guarded by its own **Cloudflare Access** application, where people sign in with a one-time code Cloudflare emails them. The Pi set-up is in the AMYBO-MC repository, `Remote/`.

- **Two addresses only:** [amy.bo/remote](https://amy.bo/remote) (everything a student needs; it redirects to amybo.org/remote) and [amybo.org/admin/remote](https://amybo.org/admin/remote/) (the organiser).
- **Signing up:** an email address (for the one-time sign-in codes), a **public user name** (2 to 24 letters, digits, spaces, hyphens or underscores; unique; shown to others and in the bioreactor's log in place of the email address), a class code, and one tick box agreeing to the log. A second box, unticked to start with and naming nobody, shares the person's email and sign-in and time record with their course supervisor: each class code either requires it (the default) or leaves it optional, as the organiser sets on the admin page; the consent is stored with its time (`supervisor_consent_at`). Nothing else is asked for. Spam protection: honeypot, Turnstile (action `amybo-remote-apply`).
- **Class codes** (`amy.bo/remote?CODE`): the organiser makes one per experiment on the admin page (8 random characters from A–Z and 0–9, about 2.8 × 10^12 possibilities; a last day, by default the course's; replace or revoke at any time; shown with its link and a QR code, and the list of people who signed up with it, each with **Remove**). A live code makes signing up immediate (`POST /api/remote/join`): no approval and no confirmation email; the address goes on the Access policy at once, and Cloudflare's emailed one-time code then proves the person owns it. The answer is the same for an address already on file, and never changes a name in use. Wrong codes are counted per caller (100 an hour, by a keyed hash of the address, never the address; raised from 10 for the 4 Dec 2026 class, see TODO.md) and overall (500 an hour); then even a right code is refused until the hour passes. At most 300 sign-ups an hour. After signing up the page shows "Getting your access ready…" for 20 s before the bioreactor's sign-in, because Cloudflare silently sends no login code to an address it has not yet applied to the policy; the sign-in step says "No code within a minute? Press Send login code again." The code is shown on a lecture screen, so it only keeps strangers out.
- **Without a code:** the same form is an application (`POST /api/remote/apply`): a confirmation email (double opt-in, `/remote/confirm/`), then the organiser assigns or rejects it. At most 3 resent confirm emails per address and 60 new applications an hour.
- **The cookie** (optional, the person's own choice): ticking "Remember this browser", or pressing "Consent to cookies to bypass future logins" on the sign-in step, sets `amybo_remote` (the experiment's number, `Path=/remote`, until the day after the last day, 180 days at most). `functions/remote/_middleware.ts` then sends that browser from /remote straight to the experiment's address while it is open; `/remote/?form` always shows the page, with "Forget this browser". Without the cookie, the page's "I signed up without cookie consent" button shows the short sign-in step. Cloudflare's own sign-in cookie on the Pi's address is strictly necessary and separate.
- **Names for the Pi:** `GET /api/remote/names?hostname=…` (the Pis' audit token) gives each let-in person's public name keyed by the SHA-256 of their email address, so the Pi's audit proxy writes names, not addresses, in the experiment log, and holds no list of addresses. The organisers appear as "AMYBO admin".
- **Admin page:** a line at the top saying whether every Access policy is in sync; experiments (name, Pi hostname, status planned/open/closed, last day of the course, the Access application id, offered on the form) and applications (assign or move, unassign, reject, delete). An experiment lets its assigned people in only while it is open and up to its last day; the admins (`ADMIN_EMAILS`) are always on its list, so the policy is never empty. Assigning someone emails them the Pi's link once Cloudflare has the new list; otherwise "Email access links" sends the waiting ones.
- **Access sync:** with the Pages secrets `CF_ACCESS_API_TOKEN` (an API token with only *Account › Access: Apps and Policies › Edit*) and `CF_ACCOUNT_ID`, every change writes the experiment's list into the Allow policy of its Access application (the one named "AMYBO remote…", or its only Allow policy) through the Cloudflare API: only its email rules are replaced, everything else is sent back as it was, and the result is read back and compared. It refuses the admin pages' own application (`ACCESS_AUD`), an application that does not protect the experiment's hostname, and a reusable policy shared with other applications. Without the secrets or the application id, the admin page shows the list to paste into the policy by hand and a button to say it is done. The cron Worker re-checks every hour and, given the same two secrets, takes people off when a course ends.
- **Withdrawing:** every access email has a link to `/remote/withdraw/`, which deletes the application and takes the person off the list (the organisers are emailed if the list must be updated by hand).
- **Ending an experiment** (Martin: "we'll only use their email addresses for login purposes and will delete them when we end the experiment"): the **End experiment** button on /admin/remote/ (with a confirm), or the cron Worker the day after the experiment's last day (UK date), closes it and deletes every application for it (assigned, waiting, rejected, unconfirmed). It brings the Access policy down to the admins, revokes the application's sessions (`revoke_tokens`), and for each person who was let in, revokes their sessions (`organizations/revoke_user`) and deletes them from Zero Trust's user list (`access/users`). Only anonymous counts stay, in `remote_experiment_records`. The last two need the token to also have *Access: Organizations, Identity Providers, and Groups Revoke* and *Access: Users Edit*. Whatever Cloudflare could not do is shown once on the page, with the exact addresses to remove; they are not stored. After an automatic end, the organisers get the steps by email, with no addresses. Unassigning, rejecting, deleting or withdrawing someone who was assigned also signs them out and removes them from Cloudflare. The organisers' "new application" email carries no personal details.
- **Time spent** (organiser only, on `/admin/remote/activity/`): each Pi's audit proxy sends `POST /api/remote/presence`, one beat per person per minute in which their browser made a request or held a connection open, keyed by the SHA-256 of the email address (no address is sent or stored with the minutes). The page groups them into sessions (a gap of more than 10 minutes starts a new one) and shows, per public name with the email, the total, the sessions and Cloudflare's sign-ins. Two CSV downloads per experiment: the whole time record, and **Export for the supervisor**, which holds only the people who ticked the sharing box and leaves out IP addresses and countries. It is time connected, not time working: a page left open still counts.
- **Retention:** sign-ups (email address and public name) are deleted when the experiment ends (the day after its last day, or End experiment, which makes today the last day); the record of who changed what and the time-spent minutes 30 days after the last day, here and on the Pi; wrong-code counts after a day.
- **Data:** tables `remote_experiments`, `remote_applications`, `remote_experiment_records`, `remote_actions`, `remote_class_codes`, `remote_join_attempts` and `remote_presence` (migrations `0014` to `0017`; `0015_remote_end_experiment.sql` which renames the first experiment to Martin's "AEP remote users" at `remote.amybo.org`). Besides ending, the cron Worker deletes unconfirmed applications after 3 days, and applications linked to no experiment after 180. See the [privacy notice](https://amybo.org/privacy/#remote-access-to-electropioreactors).
- **Code and tests:** `src/remote/` (`core.ts` rules, `access.ts` Cloudflare API, `server.ts` handlers, emails and deletion), routes in `functions/api/remote/`, `functions/api/admin/remote.ts` and `functions/admin/remote/`, pages in `src/content/docs/remote/` with `src/components/remote/`. `node --test tests/remote.test.mjs` runs the real code on node:sqlite with every migration, the dev outbox and a fake Cloudflare API. `npm run build:test && npm run test:remote` drives the pages in Chromium and WebKit at iPhone size against `wrangler pages dev` and a stand-in for Cloudflare's API (needs playwright-core: set `PLAYWRIGHT_CORE` to an install if it is not in `node_modules`).

## Zotero sync of closed-access papers (amybo.org/zotero/sync)

A one-time sign-up: a member pastes a **read-only** Zotero key (own library + notes, no write, no files), and from then on
every paper in their My Library collection **AMYBO closed** into the AMYBO group library
(`ZOTERO_GROUP_ID`, 6719845), within about 5 minutes while they are adding papers, within the hour otherwise (6 hours after a
quiet week), until they press Stop on that page or delete the key at zotero.org.

- **No key (recommended):** the person makes a private group, sets File Editing to "No group file storage", and invites the AMYBO
  Zotero account (`ZOTERO_AMYBO_ACCOUNT` in `workers/cron/wrangler.toml`), whose key is `ZOTERO_GROUP_KEY` (AMYBO
  Read/Write, Default Group Permissions Read/Write; Read Only still syncs, but leaves no notes). At most hourly (`ZOTERO_DISCOVER`, `DISCOVER_MS`) the cron lists the
  account's groups (`/users/<id>/groups`); each one other than AMYBO and not already shared with a key becomes a source
  (row `user_id = -<group id>`, `via = 'amybo'`, `owner_id`), synced exactly like a group key's, if `groupGate` passes:
  `type` Private, `libraryReading` members, `fileEditing` none, and nobody in it but its owner and the AMYBO account. Otherwise the admin is emailed once, and the AMYBO
  account leaves one standalone note at the top of that group telling its owner exactly what to change, with links to the group's
  settings pages; it is updated if the reasons change, deleted by itself once the group passes, and never synced
  (`zotero_meta` `nokey_notes`). This needs the AMYBO account's key to have Default Group Permissions **Read/Write**;
  without write access the note cannot be left, and the admin's email says so instead. A group the account
  leaves (or that is deleted) drops out; its copies stay. Invitations must be accepted by hand from the AMYBO account.
- **Two ways to sign up (`classifyKey` in `src/zotero/core.ts`, migration `0022`, `zotero_people.source`): a
  personal-library key (AMYBO closed in My Library; Zotero cannot limit such a key to one collection, so it can read the
  whole personal library, and the page says so), or the recommended way, a key with no personal access and read-only
  access to exactly one group of the person's own (not the AMYBO group). Write access, "all groups" and several groups
  are refused; a public group or one with other members is warned about. A group source is all of that group: its
  top-level items stand for AMYBO closed's own, its folders for the sub-folders. Copies link back with
  `owl:sameAs http://zotero.org/groups/<id>/items/<key>`. One sign-up per Zotero user: signing up with the other kind
  replaces the first (the old source's papers keep their group copies, no longer updated).
- **Folders:** papers in AMYBO closed and in every folder inside it, at any depth (`src/zotero/folders.ts`). A paper's
  path under AMYBO closed (e.g. Fermentation › Yeast) is matched to the group's folders: names compared ignoring case,
  accents, surrounding spaces and punctuation, with "&" as "and" and a trailing plural "s" dropped; first the whole path
  from the group's top, then the deepest folder's name if exactly one group folder anywhere has it, then the same two
  tests for each ancestor, nearest first. A paper in several folders goes in each match. With no match it goes in one
  folder, `ZOTERO_INCOMING_COLLECTION` ("Incoming closed access"), found by name or made once: the only group folder this
  code ever makes. Each path without a full match is emailed to `NOTIFY_EMAIL` once (with its paper count; also in the
  cron log, `zotero_log` and the person's status on the sync page), and again once when the group gets a folder that
  matches it; papers already in Incoming are not moved. Folders are set when the copy is made and, when the person moves
  the paper (its folders changed, `zotero_items.folders`, migration `0021`), the newly matching folder is added. Nothing
  is ever taken out of a group folder, and a copy already filed in the group does not also go into Incoming. Papers
  directly in AMYBO closed go to `ZOTERO_GROUP_COLLECTION` if set, else stay unfiled. A 304 reads no folders. Changes are found with one
  `items?since=` request for the whole library (plus `deleted?since=`), filtered to the folders under AMYBO closed;
  only the first look (or a folder new under it) lists folders one by one, saved as it goes so it can span runs.
- **Limits per run:** `ZOTERO_MAX_REQUESTS` Zotero requests (one person gets at most 60% of what is left while others
  wait) and `ZOTERO_MAX_D1` D1 queries (default 700, inside Workers Paid's 1,000). A paper failing 5 checks in a row is
  given up on (state `failed`, admin emailed once) until the person changes it.
- **What goes:** item fields, creators, abstract, DOI, tags, child notes, and PDF highlights and comments as one child
  note. Every copy gets the tag `Closed Access`. **Never** files or attachments (not read, never sent).
- **No duplicates:** an existing group copy is found by the earlier mapping, by `owl:sameAs` on the My Library item (what a
  drag leaves, as on Martin's first 50), or by `owl:sameAs` on the group item (what this sync writes, so Zotero desktop
  treats them as linked items and a later drag by hand makes no second copy). The same DOI or title without a link is
  reported and left alone.
- **Adaptive polling (the default):** the cron Worker runs every 5 minutes and checks a person every
  `ZOTERO_ACTIVE_MINUTES` (5) while their library has changed within the last `ZOTERO_ACTIVE_WINDOW_MINUTES` (60), and
  every `ZOTERO_IDLE_MINUTES` (60) otherwise, and every `ZOTERO_DORMANT_MINUTES` (360) once there has been no activity
  for `ZOTERO_DORMANT_AFTER_DAYS` (7; before any change is seen, the sign-up counts as activity). A change is a check Zotero answers 200 (the library version went up); it is
  recorded in `zotero_people.last_change_at` (migration `0019`), so each change starts the hour again. A check with
  nothing changed is one request answered 304 and reads no item rows from D1. At most 20 people and
  `ZOTERO_MAX_REQUESTS` a run, people with recent changes first, then the longest overdue.
- **"Open Zotero" link (wake):** Start syncing also answers a wake token and the collection key, shown as a
  bookmarkable link and button, "Zotero" (the line above it says new papers are shared within about 5 minutes):
  `/zotero/sync/#wake=<token>&c=<collection key>` (`src/zotero/wake-link.ts`; in the fragment, so neither reaches a
  server log). Opening it calls `POST /api/zotero/wake`, then sends the person on to
  `https://www.zotero.org/mylibrary/collections/<collection key>` (or `https://www.zotero.org/mylibrary` without one),
  whether the wake worked, was limited, failed or took over 3 s. The wake makes that one person due at once and active
  (`last_change_at` = now), so the next cron run, within 5 minutes, checks them first and then every 5 minutes for the
  hour, from any tier. The token is 24 random bytes, stored only as a hash (`wake_hash`, migration `0020`), can do
  nothing else (not stop, not read status), is replaced on a new Start and deleted on Stop; the answer names nobody. At
  most one wake a minute per person (`woken_at`), plus the per-address limit. The check runs in the cron Worker, which
  alone holds the group key, so a wake is "within 5 minutes", not instant.
- **Push (off by default):** the `ZoteroStream` Durable Object (`workers/cron/stream.ts`, logic in `src/zotero/stream.ts`, SQLite-backed as
  the Workers Free plan requires) keeps one WebSocket to Zotero's [streaming API](https://www.zotero.org/support/dev/web_api/v3/streaming_api)
  with each person's key subscribed to their own library only. A `topicUpdated` runs that person's sync 30 s after the last
  change of a burst (at most 3 minutes after the first). A key Zotero refuses closes the whole connection (code 4403), so
  keys are subscribed one at a time; the refused person is synced at once (a 403 there revokes them as below) and left out
  of the next connection. A watchdog alarm every minute runs due syncs, reconnects with backoff, picks up sign-ups and
  stops from D1, and every 2 minutes re-sends one subscription to prove the line is alive (a line left quiet for 10 minutes was found dead
  in testing). Keys are held in memory only.
  Only with `ZOTERO_PUSH = "true"` does the cron start the object; with `"false"` (the default since 10 Dec 2026) it is
  never addressed, so never created. The class and its migration stay declared, so it can be turned on later.
- **Incremental:** a sync reads only what changed, with Zotero's `since` versions; nothing changed costs one request
  (304). With push on, set `ZOTERO_SYNC_MINUTES = "1440"` too: one fixed interval for everyone, so the cron's check
  becomes a daily backup for anything the stream missed. A D1 run lock keeps a push and the cron from syncing at once.
  `ZOTERO_DRY_RUN = "true"` reads everything and refuses every write before it leaves, for a first look. A first big sync carries on every 5 minutes within `ZOTERO_MAX_REQUESTS`
  (default 35 a run on the Workers free plan, 500 with `PAID_PLAN=true`). Backoff and Retry-After are obeyed; writes carry
  `If-Unmodified-Since-Version` (and `Zotero-Write-Token` on creates).
- **Removed from the collection:** the group copy stays and is no longer updated (logged). A copy deleted in the group is
  not made again. This code never deletes anything in the group.
- **Stopping:** Stop (stop token or the key) deletes the stored key at once. A key that Zotero refuses (403) marks the
  person `revoked`, drops their key and emails `NOTIFY_EMAIL`.
- **Keys at rest:** AES-256-GCM under `ZOTERO_KEY_SECRET` (a secret on the Pages project and the cron Worker, same value).
  The group write key `ZOTERO_GROUP_KEY` is a secret on the cron Worker only. Without both, the cron does nothing.

Code: `src/zotero/` (`core.ts` mapping and matching, `api.ts` Zotero client, `sync.ts` the sync run, `stream.ts` the push,
`server.ts` the page's API), `workers/cron/stream.ts`, `functions/api/zotero/`, `src/components/zotero/SyncForm.astro`, `src/content/docs/zotero/sync.mdx`, tables in
`eventsandeye/migrations/0018_zotero_sync.sql` and `0019_zotero_adaptive.sql`. Tests: `tests/zotero.test.mjs` against an in-memory Zotero
(`tests/helpers/zotero-fake.mjs`) loaded with a recorded, sanitised fixture; `tests/zotero-stream.test.mjs` drives the push with a stand-in for
stream.zotero.org that behaves as the real one does. A read-only dry run against real libraries:
`node scripts/zotero-dry-run.mjs --hdr <file with "Zotero-API-Key: ...">` (every non-GET is refused before it leaves).

## DSP story pages (amybo.org/DSP/EXPERIMENT/Name)

The data sharing platform (DSP) page from the claude.ai prototype, moved here so that students and collaborators can sign in and take part. `amybo.org/DSP/GLAS26DEC/Martin` (any case; `amy.bo/DSP/...` already redirects to the same path here) opens experiment GLAS26DEC and plays Martin's story for it: a sequence of saved chart views, a paragraph each. The last step leads to the story's hypothesis, the forum.amybo.org thread about it (read only, each post attributed and linked, refreshed every 2 minutes at most) and a vote: "Should we test this hypothesis, and if so how?", with the author's options and **Other** (a short title of 3 to 60 characters and optional text up to 600, which everyone can then vote for). One vote per person, changeable until the author or an admin closes it. Results are shown after you vote (and to everyone once closed), split into **owners** and **viewers**.

- **Sign-in:** its own Cloudflare Access application, "AMYBO DSP", covering `amybo.org/dsp`, `amybo.org/DSP` and `amybo.org/api/dsp` (Allow: everyone, login method one-time PIN). Every call checks the Access token again against `DSP_ACCESS_AUD` (and `ACCESS_TEAM_DOMAIN`). No email address is stored: people are keyed by the SHA-256 of their address (`dsp_people.email_key`), and pages see only a random id.
- **Roles per experiment:** owners are the people signed up with the class code to the Remote course linked to the experiment (`dsp_experiments.remote_experiment_id`; for GLAS26DEC, `remote.amybo.org`), and the admins (`ADMIN_EMAILS`). Everyone else signed in is a viewer. The role is recorded with each vote, so results survive the course's sign-ups being deleted.
- **Names:** students keep the public name they chose for Remote; anyone else chooses one (same rules, unique across both) before voting or saving.
- **Saved views, notes and stories** are stored as on claude.ai, one document per person and collection (`dsp_docs`); `public/dsp/amybo.js` stands in for claude.ai's database calls, so the page's own code is the prototype's with a few lines changed. People change only their own; admins can delete anyone's.
- **Data:** the experiments' files (`index.json`, `exp/<slug>.json`, as made by `build_data.py` in AMYBO-MC `DSP/`) are read from the private R2 bucket `amybo-dsp` (binding `DSP_DATA` in `wrangler.toml`, keys `dsp/data/...`; the bucket must exist before a production deploy) through `GET /api/dsp/data/...`, behind the same sign-in, so the data is never in this public repository. Upload with `npx wrangler r2 object put amybo-dsp/dsp/data/<file> --file <file> --jurisdiction eu --remote`. The live feed (a cron Worker polling the Pi every 60 s, AMYBO-MC `DSP/live-data-options.md`) will write the same shape from D1 behind the same endpoint, so the page does not change.
- **Forum:** the organiser links a thread from the box under the hypothesis ("Organiser: forum thread and vote"). Posts are fetched server-side from `forum.amybo.org/t/<id>.json`, reduced to plain text (no markup reaches the page) and cached for 2 minutes.
- **Write-ups:** `/DSP/<EXP>/<Name>` shows that person's write-up of the experiment when they have one (`dsp_docs`, collection `writeups`): hypothesis, test, result, conclusion cycles with live charts (saved views, `/dsp/?embed=1#<view>`, framable by this site only), pictures, clips and detail pages (`/DSP/<EXP>/<Name>/<page>`). The text is a small safe Markdown (`public/dsp/writeup.js`); links may go only to detail pages, saved views, media, `#section` and https. **Customise view** copies the write-up (or starts a blank one) into the reader's own, saved under their public name; they cannot change anyone else's. Pictures, clips and model pages come from the private bucket (`dsp/media/<file>`, `GET /api/dsp/media/...`, byte ranges for video). Write-up text is loaded from SQL kept outside this repository, not seeded here.
- **Editing:** the owner's **Edit** button (on a detail page, **Edit this page**) opens one editor for the whole story: title, summary, Draft, every section (add, duplicate, reorder, delete; cycle or text), each figure (insert a saved chart, a picture or clip from the bucket; the organiser can upload), every detail page, and their vote and ranking (question, text, options; removing an option removes its votes). Each box has a live preview. Every save keeps the replaced copy in `dsp_versions` (last 100), and **History** restores any of them; unsaved edits are kept in the browser until saved. **Export** downloads the whole story as JSON and Markdown.
- **Local sign-in shortcut:** with `DEV_MODE=true` on localhost only, `/dsp/dev-login?as=martin` (the first `ADMIN_EMAILS` address) or `?as=<test address>` sets the local sign-in cookie and opens `/DSP/GLAS26DEC/Martin` (or `&to=/dsp/...`). Anywhere else it is a 404.
- **Rankings:** a poll of kind `rank` (`dsp_polls.kind`) is placed in a write-up with `{{rank}}` (`public/dsp/rank.js`). Each person puts the options in their order and may add one of their own (Other); results are Borda points, owners and viewers apart. A story owner has at most one pick poll and one rank poll per experiment.
- **Starting page and named views:** `/DSP/<EXP>` with no name is a blank starting page built only from what the Pioreactor recorded: a summary (`{{summary}}`: hours, readings, OD at 45° start and end, temperature, growth rate, electrolysis phases, sparges, the settings and automations from the Pioreactor log) and one chart with every line and every control (`{{chart all}}`). Signed-in people press **Make your own view**, add log entries (filtered by category, time and word: `{{log cats=… from=… to=… has=…}}`), notes and charts, drag the cards into order and save it under a name; it then opens at `/DSP/<EXP>/<view name>`. Views are write-up items with a `view` field, kept in the author's own `writeups` document beside their write-up, so Martin's write-up at `/DSP/GLAS26DEC/Martin` is untouched. A view name may not be a reserved word (`RESERVED_VIEW_NAMES` in `core.ts`), a person's name, or another author's view of the same experiment (409 `name_taken`); replacing your own view of the same name asks first.
- **Zooming charts** (`public/dsp/zoom.js`, maths in `public/dsp/lib.js`): drag across a chart and the box you will zoom to is drawn first, with its range; a mostly sideways drag zooms time only and the box is drawn full height. Pinch (touch or trackpad) or Ctrl/Cmd + scroll zooms in and out at the pointer; zoomed in, a one-finger or sideways swipe moves along. **+ Zoom in**, **− Zoom out** (one step back) and **Reset zoom** sit above every chart; double-click also resets. Escape cancels a drag.
- **Lighter write-up pages:** each section shows its figure first, then optional key-number callouts (the editor's **Key numbers** box, one `value | label` per line, stored as the section's `keys`), then the lead sentences; the rest folds under **More**, and lists whose items start with a distinct bold lead fold to those leads. **Show all text** in the top bar unfolds everything. Martin's words are not changed. A picture with a matching `.html` model in the bucket (for example `od-geometry.png` and `od-geometry.html`) shows **Look round the 3D model**, which opens the model in place (sandboxed: `content-security-policy: sandbox allow-scripts allow-popups`) and links to it in a new tab.
- **Rankings by drag:** drag a reason by its grip (mouse: anywhere on the row; touch: the grip) into place; the arrow keys, Home and End on a focused grip and the small ▲ ▼ buttons still work.
- **Explorer generation:** `public/dsp/index.html` is generated by AMYBO-MC `DSP/amybo-org/port.py` from the prototype; the zoom hooks (`DSP_ZOOM.attach`, `window.DSP_X`), the `?controls` embed mode and the Draft badge colour are replacements there, so re-run it rather than editing the output.
- **Browser checks:** `v9.mjs` (Playwright, run on the Mac against a local `wrangler pages dev` with a copy of the state) checks the starting page, saving views and name clashes, marquee, pinch, wheel and button zoom, the model, mouse, touch and keyboard ranking, folding, and axe, at desktop and phone widths in light and dark.
- **Reports (the Lab):** `/DSP/reports` and `/DSP/reports/<name>` open the report builder, `public/dsp/lab/` (plain ES modules and a vendored uPlot, no build step; `js/core/` is pure and unit-tested in `tests/lab/`, `js/ui/` is the page, `js/config.js` switches between this site and a stand-alone file-served copy). One report compares up to eight experiments on shared, linked charts (hours since start, clock time, or matched at an OD), with growth numbers in plain words, the experiment log, notes, and photos and video placed on the charts by the time they were taken (each can be shifted). The server side is `src/dsp/lab.ts` with its checks in `src/dsp/lab-core.ts`: `/api/dsp/lab/docs/reports|media` (one list per person in `dsp_lab_docs`, migration 0026; report names are unique across people; nobody writes another person's list), `/api/dsp/lab/media/<file>` (uploads by organisers and class-code students only, named `u-<person id>-<random>.<ext>`, 95 MB a file and 1 GB a person, byte ranges for video, deleted only by their owner) and `/api/dsp/lab/index.json` (more experiments for the Lab's list, from `dsp/data/lab-index.json` in the bucket; empty when absent). **Fork** on any saved report (your own too) calls `POST /api/dsp/lab/fork { author, key }`: a new report in your own list, named `<name> copy` (then `copy 2`…), titled `… (copy)`, with `forkedFrom { author, key, name, by }` recorded by the server and kept across later saves (the page cannot set or forge it); the original is not touched, and the copy shows "Forked from <name> by <person>", linked while the original exists. Forking follows the rule for saving (signed in with a public name), so outside viewers may fork. A write-up's **Compare** button opens `/DSP/reports?add=mn01/<experiment>`. Tests: `npm run test:dsp` (server, `tests/dsp-lab.test.mjs`) and `npm run test:lab` (the four test files that read real experiment files skip themselves unless `tests/lab/fixtures/` holds them; it is git-ignored).
- **Code and tests:** `src/dsp/` (`core.ts` rules, `server.ts` handlers and sign-in), `functions/api/dsp/[[path]].ts`, the page route in `functions/_middleware.ts`, `public/dsp/` (page, `amybo.js`, picture), migration `0025_dsp.sql` (tables and Martin's ported story, views and vote). `tests/dsp.test.mjs` also covers named views, the starting page, the media sandbox header and the zoom, list, fold, summary and log helpers in `lib.js`. `npm run test:dsp` runs the real code on node:sqlite with every migration.

## Deploying from GitHub (the quick route)

`.github/workflows/deploy.yml` deploys from GitHub Actions on every push, so nothing has to run on a laptop. It has three jobs:

- **build** has no secrets at all: it installs, builds the site and hands it on as an artifact.
- **dev** runs on every push to any branch, with no approval. It deploys the static pages to the Pages branch `dev`, served at **dev.amybo.org** with a `noindex` header, with no Functions and no database binding, so dev code can never reach live registrations (the registration form does not work there). The last push wins.
- **production** runs only for pushes to `main`, after dev, in the `production` GitHub Environment, so it waits for your approval. It installs without running package scripts before it touches the Cloudflare token, creates the D1 database in the **EU jurisdiction** if it is missing (`amybo-rsvp-eu`), applies the migrations and the insert-only seed, runs the link-page SQL in `db/links/*.sql`, binds the R2 bucket `amybo-links` as `LINKS_BUCKET` if it exists, sets the secrets, deploys the site with its Functions, deploys the amy.bo Worker (only when the repository variable `DEPLOY_AMYBO_WORKER` is `true`) and deploys the cron Worker.

So the routine is: push, check dev.amybo.org, and when `main` is right, approve the waiting production job.

One-off set-up:

1. **Cloudflare API token** (My Profile → API Tokens → Create Token → Custom): *Account: Cloudflare Pages: Edit*, *Account: D1: Edit*, *Account: Workers Scripts: Edit*, *Zone: Workers Routes: Edit* (on amy.bo, for the amy.bo Worker's routes) and *Account: Workers R2 Storage: Read* (the deploy checks the image bucket), for this account only. Copy it and the **Account ID**.
2. **Turnstile** (dashboard → Turnstile → Add widget): hostnames `amybo.org`, `www.amybo.org` and `amybo-4p1.pages.dev` (the project's own pages.dev address; `amybo.pages.dev` belongs to someone else), managed mode.
3. **Resend**: add the domain `amybo.org` in the EU region, add the DNS records it shows (proxy off), verify, create an API key with sending access only.
4. **GitHub** (repository → Settings → Secrets and variables → Actions). Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TOKEN_SECRET` (`openssl rand -hex 32`; never paste it anywhere else), `RESEND_API_KEY`, `TURNSTILE_SECRET_KEY`. Variables: `PUBLIC_TURNSTILE_SITE_KEY`; `SITE_URL` (the address emails link to: `https://amybo-4p1.pages.dev` until amybo.org is attached, then `https://amybo.org`); `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` once step 6 below is done.
5. **Environment** (Settings → Environments → `production`): add yourself as a required reviewer and restrict deployment branches to `main`. Every production deploy then waits for an approval from a two-factor-authenticated GitHub account. The `dev` environment is created by the first run and needs no reviewer.
6. **Cloudflare Access** for the admin page, with **two-factor sign-in**: see step 6 of the manual set-up below. The admin page refuses any sign-in whose token does not report a second factor.
7. **dev.amybo.org** (Cloudflare → Workers & Pages → `amybo` → Custom domains): add `dev.amybo.org`, then in the amybo.org DNS change the `dev` CNAME it creates to point at `dev.amybo-4p1.pages.dev`, so it follows the `dev` branch instead of production.

## Two-factor authentication on the logins that reach other people's data

These accounts can reach every registrant's details, so each needs two-factor authentication:

| Login | Why | Where to turn it on |
| --- | --- | --- |
| Cloudflare (every member of the account) | D1 database, Pages secrets, Access policy | My Profile → Authentication → Two-factor; Manage Account → Members → require 2FA |
| GitHub (amy-bo organisation) | pushes deploy to the live database | Organisation settings → Authentication security → Require two-factor authentication |
| Resend | delivery logs list every recipient | Settings → Account → Two-factor authentication |
| Google account for hello@amybo.org | receives organiser notifications and BCC exports | Google Account → Security → 2-Step Verification |
| The admin page itself | every registration | Cloudflare Access policy with MFA and a session of 12 hours or less; enforced in code as well (second factor, `ADMIN_EMAILS`, `ACCESS_MAX_AGE_HOURS`) |

## Setting up Cloudflare (first deploy)

You need a Cloudflare account with the amybo.org zone (already there, since DNS is on Cloudflare), and admin rights on the amy-bo GitHub organisation.

1. **Create the database.**

   ```sh
   npx wrangler login
   npx wrangler d1 create amybo-rsvp-eu --jurisdiction eu
   ```

   Put the printed `database_id` into both `wrangler.toml` and `workers/cron/wrangler.toml`, commit, then create the tables and the 13 November event:

   ```sh
   npx wrangler d1 migrations apply amybo-rsvp-eu --remote
   npx wrangler d1 execute amybo-rsvp-eu --remote --file seed/2026-11-13-london.sql
   ```

2. **Connect GitHub.** In the Cloudflare dashboard: Workers & Pages → Create → Pages → Connect to Git. When GitHub asks, install the Cloudflare Pages app on the **amy-bo** organisation and give it access to **only** the `website` repository. Choose `amy-bo/website`, production branch `main`, framework preset Astro, build command `npm run build`, output directory `dist`. Add the build variable `NODE_VERSION` = `22`. Pages reads the D1 binding and variables from `wrangler.toml`. On this route every preview would also get the Functions and the live database binding, so set **Settings → Builds → Branch control → Preview branches: None**, or use the GitHub Actions route above, which deploys previews as static pages only.

3. **Turnstile.** Dashboard → Turnstile → Add widget for `amybo.org` (and `amybo-4p1.pages.dev`, the project's own pages.dev address), managed mode. Add the **site key** as the Pages build variable `PUBLIC_TURNSTILE_SITE_KEY` (the build fails without it, so a test key can never reach the live site), and the **secret key** as the secret `TURNSTILE_SECRET_KEY`.

4. **Resend.** In Resend, add the domain `amybo.org`. Resend shows a few DNS records (an MX and a TXT record on a `send` subdomain, and a DKIM TXT record). Add them in Cloudflare DNS with the proxy **off** (DNS only), then click Verify in Resend. These records sit on subdomains, so the existing Google mail for the domain keeps working. Create an API key with **sending access** only.

5. **Secrets.** In the Pages project → Settings → Variables and secrets, for Production (and Preview if you use previews):

   | Secret | Value |
   | --- | --- |
   | `TOKEN_SECRET` | output of `openssl rand -hex 32`; keep it stable, because changing it breaks every link already emailed |
   | `RESEND_API_KEY` | the Resend key |
   | `TURNSTILE_SECRET_KEY` | the Turnstile secret key |

   Never set `DEV_MODE` on Cloudflare.

6. **Cloudflare Access for the admin page, with two-factor sign-in.** Zero Trust → Access → Applications → Add → Self-hosted. Add these destinations: `amybo.org/admin/*`, `amybo.org/api/admin/*`, `www.amybo.org/admin/*`, `www.amybo.org/api/admin/*`, `amybo-4p1.pages.dev/admin/*`, `amybo-4p1.pages.dev/api/admin/*`, `*.amybo-4p1.pages.dev/admin/*` and `*.amybo-4p1.pages.dev/api/admin/*`. Add a policy *Allow* for the admins' email addresses, and turn on **Require multi-factor authentication** for the policy (Access's own MFA: an authenticator app or security key), or use an identity provider that enforces MFA. The email one-time PIN alone is not a second factor. With Cloudflare's per-application MFA (the application's Authentication → MFA → Customize MFA settings → Authenticator application; users enrol at `<team>.cloudflareaccess.com/AddMfaDevice`, which needs the App Launcher enabled for them), Access asks for the authenticator code but its tokens still report only `onetimepin`, so set `ACCESS_MFA = "application"` in `wrangler.toml` and keep that application setting on. Otherwise the admin page checks the token's methods itself and names them when it refuses; other method names can be accepted with `ACCESS_MFA_METHODS`. Set the application's **session duration to 12 hours or less**: the admin page refuses a sign-in token older than `ACCESS_MAX_AGE_HOURS` (default 12), and its refusal links to `/cdn-cgi/access/logout` to sign in again. The code also admits only the addresses in `ADMIN_EMAILS` in `wrangler.toml` (now `hello@amybo.org`), whatever the Access policy allows, so add any further admin there as well as in the policy. Save, then copy the application's **Audience (AUD) tag** into `ACCESS_AUD` in `wrangler.toml`, and your team domain (Zero Trust → Settings → Custom pages, e.g. `amybo.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`. Commit and push. The functions refuse admin requests without a valid Access token even if the Access policy is misconfigured.

7. **Cron Worker.** Deploy the scheduled-jobs Worker and give it the same secrets:

   ```sh
   npx wrangler deploy --config workers/cron/wrangler.toml
   npx wrangler secret put TOKEN_SECRET --config workers/cron/wrangler.toml
   npx wrangler secret put RESEND_API_KEY --config workers/cron/wrangler.toml
   ```

8. **Test on the preview URL** (`https://amybo-4p1.pages.dev`): register with your own email, confirm, change and cancel; open `/admin/rsvps/` and check it asks you to log in.

Local development of the functions: copy `.dev.vars.example` to `.dev.vars`, fill in `TOKEN_SECRET`, then `npm run build && npm run db:migrate:local && npm run pages:dev` and open http://localhost:8788. Emails, including calendar attachments, are printed to the console and stored in a local outbox instead of being sent.

## Cut-over from Netlify to Cloudflare Pages

- [ ] Steps 1 to 8 above done, and the preview site checked page by page against the live site (REVIEW.md lists every page).
- [ ] Event page facts confirmed: times, room and entrance, in-person maximum, tour capacities and registration deadline (set on the admin page).
- [ ] Joining instructions version 1 checked on the admin page, including the Google Meet link and room details (or a note that they will follow).
- [ ] Resend domain shows **Verified**; a test registration email arrives and is not in spam.
- [ ] **Gate, not a tick-box:** calendar invitations checked with real sends to a Gmail and an Outlook address. The invitation shows as an invitation (check the raw message has `Content-Type: text/calendar; method=REQUEST`), adds to the calendar, and a session time change produces an update rather than a duplicate. If Outlook only shows a file, tell andeye before opening registration.
- [ ] Session hosts, the two Google Meet links and final times entered on the admin page.
- [ ] In Pages → Custom domains, add `amybo.org` and `www.amybo.org`. Cloudflare replaces the existing DNS records that point at Netlify. Wait for the certificate to show Active.
- [ ] Check https://amybo.org, a few old URLs (for example `/docs/overview/`, `/docs/pioflo/pioflo-v0.01/`, `/about/`), the event page, registration end to end, and that `/admin/rsvps/` needs a login.
- [ ] In Netlify, remove the custom domain from the old site, then delete or disable the site so it stops building.
- [ ] Archive the `amy-bo/pages` repository with a README note pointing to `amy-bo/website`.
- [ ] Update links that point at the old repository (forum, YouTube descriptions, GitHub organisation profile).

**Rollback:** in Cloudflare DNS, point `amybo.org` back at the Netlify site (the Netlify site keeps working until it is deleted), so do not delete it until the new site has run cleanly for a while.

## Changes

Done work is logged in [CHANGELOG.md](CHANGELOG.md); what remains is in [TODO.md](TODO.md).

## Licence

Website code MIT ([LICENSE](LICENSE)); Events&I in `eventsandeye/` AGPL-3.0; page text CC BY 4.0; AMYBO photos and images CC BY-SA 4.0. Details in [LICENSE-CONTENT.md](LICENSE-CONTENT.md).
