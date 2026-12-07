# Ticketing hub

A private dashboard for promoters and bands who sell the same show through several ticket platforms. It pulls the sales together so you can see, per show, how many tickets have gone, through whom, and how fast.

- One row per show, with listings from different platforms grouped by date and venue (or linked by hand)
- Sold against capacity, gross, and sales in the last 24 hours and 7 days, with a chart per show
- Box-office totals from the venue, entered by hand as they email them
- CSV upload for any platform that isn't connected
- Every past show from your connected platforms, with a search by name, venue, date or platform
- A projected finish for each show, learned from how your past shows sold
- Sales updates by email to your band, agent or co-promoter, sent by hand or on a schedule per show (daily at 08:00 unless you change it, with a sync first)
- An email to the admin addresses, and nobody else, when a sync breaks or a platform wants a login code

**Capacity** is everything on sale for a show. **Allocation** is one seller's share of it, including the venue's. Capacity is the allocations added up unless you override it.

## Platforms

| Platform | How | What you need |
|---|---|---|
| DICE | Partner API | A Ticket Holder API token from MIO (the Event API token won't work) |
| Gigantic | Dashboard Reporting API | An API key, issued by Gigantic on request |
| WeGotTickets | Signs in to the client admin and reads the sales report | Your client admin username and password |
| Anything else | CSV upload | A sales or order export |

WeGotTickets has no API, so the hub reads the site with a browser. Check that their terms allow this for your account. The hub never tries to get past a "verify you are human" check; if one appears, the sync stops and tells you.

This project isn't affiliated with any of these companies. Their names and logos belong to them.

## Projections

On its first sync the hub reads your whole sales history. For each upcoming show it looks at how past shows filled up from the same number of days out, and gives more weight to ones with a similar name, venue, size and time on sale. It tests itself by hiding the endings of past shows and predicting them, uses that to tune the weighting, and repeats it whenever a show finishes. The likely range comes from how far out those tests were.

It needs at least five past shows with 15 or more sales; until then it assumes the last fortnight's pace continues. It covers advance sales only, and never appears in update emails.

## Set up

You need [Docker](https://docs.docker.com/get-docker/) with Compose 2.24 or newer, and a machine that stays on. Get the code:

```bash
git clone https://github.com/robotneedshome/ticketing-hub.git
```

```bash
cd ticketing-hub
```

Then build and start it:

```bash
docker compose up -d --build
```

```bash
docker compose logs ticketing
```

The log shows a setup code. Open <http://localhost:8080>, enter the code and choose a password. You'll land on **Settings**, where you add your keys and logins. Each platform is checked as soon as you save it.

Set `TZ` in `.env` if you aren't in the UK. See [.env.example](.env.example) for everything that can be set there instead of on the Settings page. A value saved on the Settings page wins over `.env`.

### Using it from your phone or another computer

The port is only open to the machine it runs on. Don't publish it to the internet directly. Either:

- use a private network such as [Tailscale](https://tailscale.com/kb/1242/tailscale-serve), or
- put an HTTPS reverse proxy (Caddy, Traefik, nginx) in front. It must pass the original `Host` header and set `X-Forwarded-Proto`.

If your proxy already signs people in (Authelia, Authentik), set `SSO_KEY` to a long random string and have the proxy send it as `X-Sso-Key`, with the username in `Remote-User`. The proxy must overwrite both headers if a visitor sends them. `SSO_USER` limits access to one username. The hub's own password page is then switched off.

### Forgotten password

```bash
docker compose exec ticketing node src/cli.js reset-password
```

## Your data

Everything lives in `data/`. Back up the whole folder.

- Keys and passwords are encrypted in the database with `data/secret.key`. Someone with the whole folder can read them, so treat it, and its backups, like a password. To keep the key elsewhere, set `SETTINGS_KEY`. Losing the key means entering your logins again; sales history isn't affected.
- Saved keys and passwords are never sent back to the browser.
- Ticket buyers' names and emails aren't stored.
- Your credentials go only to the platform they belong to.

To update, run `git pull`, then `docker compose up -d --build` again.

## Limits

- Built for UK shows: wording and date formats are British, and totals across shows assume one currency.
- Platforms change their sites and APIs without notice. When a sync fails, the last good figures stay and are marked as old.
- One password, one user.

## Adding a platform

1. Write `src/sources/<id>.js` exporting `async function sync(ctx)`, which returns `{ events, orders }`. `gigantic.js` is a short API example, `wegottickets.js` a browser one.
2. Describe it in `src/sources/index.js`. Its `fields` create the form on the Settings page, and reach your code as environment variables.
3. Add a colour for it in `public/styles.css` (`--s-<id>`) and, if you like, its logos in `public/logos`.

For a local preview with made-up shows (Node 22.13 or newer):

```bash
npm install
```

```bash
DATA_DIR=/tmp/hub-demo node scripts/seed-demo.mjs
```

```bash
npm run dev -- /tmp/hub-demo
```

## Licence

[MIT](LICENSE). The ticket platforms' names and logos (`public/logos`) aren't covered by it: they belong to their owners and are only there to identify each platform.
