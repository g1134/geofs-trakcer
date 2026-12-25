# GeoFS Sky Tracker

A FlightRadar24-style live tracker for GeoFS. Pilots fill in a small panel inside GeoFS (flight number, squawk, departure and arrival airports as 4-letter ICAO codes, which are filled in from the GeoFS flight plan). Anyone can then watch that flight on a live map with route, altitude, ground speed, vertical speed (fpm), heading, estimated arrival, flight time and an altitude/speed profile.

It has two parts:

| Part | What it is |
|---|---|
| `server.js` + `public/` | The website and its live data server. Node 18+, no dependencies to install. |
| `userscript/geofs-live-tracker.user.js` | The Tampermonkey script that runs inside GeoFS and sends your position to the website. |

## Windows quick start

Install Node.js (the LTS version from https://nodejs.org), then double-click **start.bat** (or **start-demo.bat** for the simulated flights). Do not double-click `server.js` itself: Windows opens it with the wrong program and shows a "Windows Script Host" syntax error. Keep the window open while the server is running.

## Try it in 30 seconds (no GeoFS needed)

```bash
node server.js --demo
# open http://localhost:3000
```

Demo mode runs six simulated flights so you can see everything working.

## Use it with GeoFS on your own computer

1. `node server.js` and leave it running.
2. Install the Tampermonkey browser extension.
3. Open http://localhost:3000/geofs-live-tracker.user.js and press Install.
4. Open GeoFS. A small **Sky Tracker** panel appears at the left edge (drag it anywhere).
5. Enter flight number and squawk, then check the departure and arrival airports as **4-letter ICAO codes** (e.g. `OMDB` and `EGLL`; `DXB` and `LHR` are IATA codes and are refused with a hint). If you have a flight plan in GeoFS the two airports fill in by themselves. Press **Start tracking**.
6. Press **Open your flight page**. Share that link with anyone who can reach your server.

### Changing your details while you fly

Tracking does not have to stop to fix something. The boxes stay editable: change the flight number, squawk, departure or arrival, then press **Update details** (or Enter). Changed boxes are outlined in amber until they are sent. If the radar refuses a change (unknown airport, a flight number another pilot is using) you get the reason and keep tracking with your previous details. Press **Stop tracking** only when you want your plane off the map.

### DIVERTED warning

If you change your arrival airport after you have taken off, your flight shows a red **DIVERTED** warning at the top of its card ("Was going to OMAA Abu Dhabi. Now going to OMDB Dubai."), a DIVERTED tag in the flight list and on the map label, and the map draws a faint line for the original plan and a red dashed line from where you changed it. Changing the destination back to the original clears the warning. Fixing a typo before takeoff does not count as a diversion.

### ACARS messages

While you are tracking, the Radar panel has an **ACARS message** box. Pick a type (TELEX, OPS, WEATHER, MAINT or URGENT), type up to 220 characters and press Enter or **Send ACARS**. The message appears, with its UTC time, in the **ACARS** list on your flight card for everyone watching. The newest message is on top, the last 60 are kept, and they disappear with the flight. One message per 1.5 seconds. Text is shown as plain text (`<` and `>` are removed).

### Flight plan auto-fill

The script reads the flight plan loaded in GeoFS (it only reads it, it never calls any GeoFS function). The first waypoint (`DPT`) and last waypoint (`DST`) give the From and To airports, so the boxes fill themselves. Rules:
- The airport comes from the waypoint's ICAO name, or if that is not an airport (a runway name, say), from the nearest airport to that waypoint.
- Anything you type yourself is kept. A box is only overwritten when the flight plan itself changes. If you change the plan mid-flight, the new destination is sent straight away and the flight shows DIVERTED.
- With no flight plan, while you are parked at an airport, the departure box is set to that airport.
- **The route on the map is your flight plan.** The whole waypoint path is sent to the website, which draws the blue dashed line through your waypoints (with their names when zoomed in) instead of a straight line between the airports. The distance to go, progress and arrival time follow that path. Edit a waypoint in GeoFS and the line updates. If the From/To boxes no longer match the plan (you typed a different airport), the straight line is used instead.
- Untick **Fill airports from my GeoFS flight plan** to turn it off.
- If it does not fill anything, open the browser console (F12) and look for lines starting with `[GeoFS Sky Tracker]`; they say what the script found.

## Put it online so other people can use it

Anyone who flies needs to reach the same website, so host the server somewhere public. Any host that runs Node works (a small VPS, Render, Railway, Fly.io, a Raspberry Pi with a tunnel).

- It listens on `PORT` (default 3000). Put it behind HTTPS (Caddy, nginx, or your host's built-in HTTPS). GeoFS is an HTTPS site, and browsers are happiest when the radar is HTTPS too.
- Behind a proxy set `TRUST_PROXY=1`, so visitor IPs and the public address are read correctly.
- Set `PUBLIC_URL=https://radar.example.com` if the address the script should use differs from what the proxy passes along.
- Your install link is then `https://radar.example.com/geofs-live-tracker.user.js`. The server bakes its own address into that script, so each pilot only has to click Install.
- Docker: `docker build -t geofs-sky-tracker . && docker run -p 3000:3000 -v geofs-sky-tracker-data:/data -e TRUST_PROXY=1 -e ADMIN_KEY=choose-a-long-key geofs-sky-tracker`

Environment variables: `PORT`, `HOST`, `PUBLIC_URL`, `TRUST_PROXY`, `DEMO=1`, `CARTO_KEY` (optional), `DATA_DIR`, `ADMIN_KEY`, `PHOTO_REVIEW`, `PHOTO_UPLOADS_PER_HOUR`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_BUCKET`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` (optional).

## Aircraft photos

The **Aircraft photos** page (`/photos`) lets anyone add a photo of an airline's aircraft. The uploader enters the airline's 3-letter callsign (for example `UAE`) and the aircraft type (for example `A350`), reads the photo guidelines (no NSFW content, no hate, no personal details, only photos they own and so on), ticks the confirmation box and presses Upload.

When someone starts tracking a flight whose number begins with that callsign, for example `UAE223`, and the aircraft GeoFS reports matches the type (A350 matches "Airbus A350-900"), the photo shows at the top of the flight card for everyone who opens it. If there is no photo yet, the card offers an "Add one" link that opens the upload form already filled in. A flight number that does not begin with 3 letters (like `QR123`) gets no photo.

How photos are kept safe:
- **Review first.** Every upload waits for your approval before anyone can see it. Open `/admin`, enter the admin key and press Approve or Remove. The key is printed in the server window the first time you start it and saved in `data/admin-key.txt`. Set your own with `ADMIN_KEY` (at least 8 characters). Set `PHOTO_REVIEW=off` to publish photos immediately and rely on reports instead.
- **Reports.** Every photo has a Report button. When 2 different visitors report a photo it goes back to the review queue and disappears from the site until you decide.
- **Blocking.** "Remove and block uploader" stops that visitor (by a private hash of their connection) from uploading again.
- **Checks on every upload.** The file must really be a JPG, PNG or WebP of at least 800 x 400 pixels and at most 6 MB, duplicates are refused, each visitor can upload 5 photos per hour, and uploads only work from your own site. The browser shrinks each photo to 2000 pixels and re-saves it, which also removes camera and location data.
- **Where it is stored.** Photos are saved in `data/photos` with their details in `data/photos.json` (set `DATA_DIR` to move them, for example onto a persistent disk when hosting). Back this folder up if you care about the photos. There is no automatic nudity detection, so the review step is what keeps the site clean. Only you see the pending queue.

## Keeping photos online (free, for hosts with no permanent disk)

Hosts like Render's free plan delete files whenever the site restarts or is updated. To keep the photo library (and the approval queue) safe, the site can save it to a free Supabase Storage bucket. Live flights are unaffected, they are never saved.

1. Make a free account at supabase.com and create a project (pick the region nearest your pilots, and save the database password somewhere).
2. In the project, open **Storage**, press **New bucket**, name it `geoskytrack`, leave **Public bucket** switched OFF, and create it.
3. Open **Project Settings, then API** (or **Data API**). Copy the **Project URL** (like `https://abcdxyz.supabase.co`) and the **service_role** secret key. This key is a master password for your project: put it only in your host's environment variables, never in GitHub, never in a chat.
4. In Render (or your host) add three environment variables: `SUPABASE_URL` = the project URL, `SUPABASE_SERVICE_KEY` = the service_role key, `SUPABASE_BUCKET` = `geoskytrack`.
5. Restart. The server window or Render log says `Photo storage: Supabase Storage (bucket "geoskytrack")`.

How it works: the photo list is saved online after every change, each photo file is saved online when it is uploaded, and after a restart the site reads the list back and fetches photo files from the bucket when they are first needed. If the storage is unreachable at startup the site still starts, and it never overwrites the online list until it has read it. The site also touches the bucket twice a day, because Supabase's free plan may pause projects that nobody uses for a week.

## What you see for each flight

Position on the map with a rotating aircraft icon, flown path coloured by altitude, dashed planned route (great circle), departure/arrival airports, progress bar, departure time, **estimated arrival** (from remaining distance and your smoothed ground speed), time in the air, distance flown/to go, altitude, ground speed, **vertical speed (fpm)**, heading, indicated airspeed, squawk (7500/7600/7700 are highlighted), flight phase (taxi, climb, cruise, descent, approach, landed), and a hoverable altitude / speed / vertical speed chart.

Share links look like `/flight/QR123`. Opening one before the pilot has started tracking waits for the flight to appear.

## Notes and limits

- **Flight numbers are unique while live.** If someone is already tracking `QR123`, the script says so instead of taking it over. A pilot is identified by a random key stored in Tampermonkey, never shown. If a pilot changes their flight number while flying, it is still the same flight (history and trail are kept) and anyone watching it is moved to the new number automatically.
- **Airports.** Only airports in `data/airports.json` (about 19,000 airports with a 4-letter ICAO code, from OurAirports) are accepted. Each one also shows its IATA code in the airport lookup.
- **Live flights are held in memory.** Restarting the server clears them (photos are saved to disk and are kept). A plane disappears from the map as soon as its pilot presses Stop tracking or closes the GeoFS tab. If a pilot's computer crashes or loses internet without saying goodbye, the plane shows as offline after 45 seconds and is removed after 2 minutes.
- **Arrival time is an estimate.** It uses the straight-line distance to the destination, not your flight plan, so it is most accurate in cruise.
- **Privacy.** Photo uploaders are never identified: the site keeps only a salted hash of their connection, for rate limits and blocking. The script sends position, altitude, speeds, aircraft type and what you typed. Your GeoFS name is only sent if you tick "Show my GeoFS name on the map".
- **Protection.** Input is validated, requests are rate limited, only 500 flights can be live at once, and all text is rendered safely. There are no accounts, so treat it as a public, community-run tool.
- **Map background.** By default the map uses OpenStreetMap tiles (shown dark by recolouring them) and Esri satellite imagery, so it works with no setup. The OpenStreetMap tile servers are run by volunteers and are meant for light use: if your site gets busy, get a free key from https://carto.com/basemaps/apikey/ and start the server with `CARTO_KEY=yourkey` (Windows: `set CARTO_KEY=yourkey` before `node server.js`). The site then uses CARTO's dark and light maps. CARTO's free tier covers non-commercial use up to 5 million tile requests a month.
- **GeoFS internals.** The script reads GeoFS's `geofs.aircraft.instance`, `geofs.animation.values` and `geofs.flightPlan`. If a value is missing or its units look wrong, it works out ground speed, vertical speed and heading from your position history instead. If GeoFS changes these internals, `readTelemetry()` (live data) and `readFlightPlan()` (flight plan) in the userscript are the two functions to adjust.

## Credits

Leaflet (BSD-2-Clause), the B612 typeface by Airbus/Intactile DESIGN (SIL Open Font License), airport data from OurAirports (public domain), map data from OpenStreetMap contributors, imagery by Esri, and optionally CARTO basemaps.


## Sign in with Discord, pilot profiles and stats

Pilots can sign in with Discord at `/profile`. A profile keeps flights, hours, distance, landing rates, airports and aircraft, and it can show the pilot's Discord name on their flights on the map.

**Turn it on (free):**

1. Go to https://discord.com/developers/applications, press **New Application** and name it.
2. Open **OAuth2**. Under **Redirects** add `https://YOUR-SITE/api/auth/discord/callback` (use your real site address, exactly, no trailing slash) and save.
3. Copy the **Client ID** and press **Reset Secret** to get the **Client Secret**.
4. In Render add `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`. Keep the secret out of GitHub and out of chat. Optionally add `SESSION_SECRET` (any long random text).
5. Redeploy. The **Sign in** button appears in the top bar once both variables are set.

**How a pilot links GeoFS to the profile:** sign in, press **Get a link code**, then in the GeoFS panel open **Settings**, type the code under **Link to your Discord profile** and press **Link**. From then on, flights that land at an airport are counted (at least 2 minutes in the air and 5 nm flown). Demo flights and flights closed mid-air are not counted.

**What is stored:** Discord user ID, display name and avatar (Discord's `identify` scope only, no email, no servers). No Discord token is kept. Pilot keys are stored only as hashes. Profiles are saved in `data/profiles.json` and, when Supabase is set up, in the same bucket as the photos. Pilots can hide their name, hide their public page, unlink or delete their profile at any time.


## Remote control (fly from the radar)

A pilot who is signed in with Discord and linked to their GeoFS panel can open `/control` and send commands to their own plane:

- **Autopilot:** on/off, heading (0-360), altitude (0-60,000 ft), speed (40-700 kt), vertical speed (-6,000 to 6,000 fpm).
- **Cockpit switches:** landing gear, flaps up/down one step, speed brakes, parking brake. GeoFS does not report these positions, so each button switches once. The gear is locked on the ground and the parking brake only works on the ground.

How it stays safe:

- It is **off by default**. The pilot must tick **Allow remote control from my radar profile** in the panel Settings, and it only works while tracking.
- Only the signed-in owner of the linked pilot can send commands, and only to their own flight. Commands are a fixed list with checked values, so nothing else can be run. Demo flights never accept commands.
- Unticking the box, stopping tracking or closing GeoFS ends control at once. Unanswered commands expire after 15 seconds.
- The panel asks the website for commands every 1.5 seconds, so a command takes about 1 to 3 seconds to arrive.

Nothing extra to configure on the server. It needs the Discord sign-in from the section above.
