# 🚌 Travel Reminder

A simple location-based reminder web app. Set your destination (city/village), start
tracking while you travel, and the app sounds an **alarm + notification + vibration**
when you get close to your stop — so you never miss it while dozing on the bus.

## Features
- 🔎 Search any city/village by name (OpenStreetMap) or tap the map to drop a pin
- 🎯 Adjustable alert distance (200 m to 10 km before arrival)
- 📍 Live GPS tracking with distance-to-destination, accuracy, and last-update time
- ⏰ Loud alarm + browser notification + phone vibration on arrival
- 📱 Mobile-friendly, works in any modern browser. No install, no backend.

## How to run

It's just static files. Pick any one:

### Option A — open directly
Double-click `index.html`. (Some browsers restrict GPS on `file://`, so Option B is safer.)

### Option B — run a tiny local server (recommended)
```bash
# Python 3
python -m http.server 8000
```
Then open `http://localhost:8000` in your browser.

> For GPS on a phone, you need **HTTPS** (or localhost). Easiest free option:
> deploy the folder to GitHub Pages / Netlify / Vercel and open the HTTPS link on your phone.

## How to use (mobile)
1. Open the site over **HTTPS** on your phone.
2. **Add to Home Screen** (Chrome: ⋮ → Install app / Add to Home screen; Safari: Share → Add to Home Screen).
3. Open the installed app, search your destination (or tap the map).
4. Set the alert distance (e.g. 1 km before).
5. Tap **Start journey** and allow **location + notifications**.
6. You can minimize the app. Leave the “Travel Reminder is active” notification;
   don’t swipe the app away from Recents. The alarm + notification fires when you’re within range.

## Background behaviour
- Works best when **installed as a PWA** (Add to Home Screen).
- While tracking, a persistent notification keeps GPS checks alive when minimized.
- Trip state is saved: if the browser reloads the page, tracking **auto-resumes**.
- Fully **force-closing** the app/browser still stops GPS (browser limitation). Don’t kill it from Recents.
- iOS Safari is stricter than Android Chrome; notifications + reopen-to-resume help most there.

## Next step → Native mobile app
For 100% reliable background GPS even after force-close, a native Android/iOS app
is the next step. Tell me when you're ready and we'll plan that.
