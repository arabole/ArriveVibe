# 🚌 Travel Reminder — Android app

An offline-friendly location alarm: set your destination, start your journey, and
the phone sounds a **loud repeating alarm + vibration + notification** when you get
close to your stop — even when the **screen is locked or the app is minimized**.

This was originally a web app. It is now packaged as a **native Android app** using
[Capacitor](https://capacitorjs.com/), and — importantly — the whole journey runs in
**native Android code**, not in the WebView.

- Free, no Play Store, no accounts, no backend.
- Reuses the same map / search / UI as the web version (`www/`).
- GPS, the distance check and the alarm all live in an Android **foreground service**.
- The alarm is a looping **alarm-stream ringtone** plus vibration plus a **full-screen
  lock-screen alarm**, exactly like a clock app.

### Why the earlier version went quiet when the phone was locked

The old build let the background-geolocation plugin collect GPS fixes but then handed
each one back to **JavaScript in the WebView** to work out the distance and sound the
alarm. Android freezes a background WebView the moment the screen turns off (Chromium
background throttling plus Doze), so those callbacks never ran: no distance check, no
alarm. The alarm itself was WebAudio + `navigator.vibrate` + JS-scheduled notifications,
which are equally dead in a frozen WebView.

Google Maps keeps working when locked because its navigation logic is native. This app
now does the same thing:

| Piece | Where it runs now |
| --- | --- |
| GPS fixes | `ArrivalService`, a `location` foreground service holding a partial wake lock |
| Distance check | `ArrivalService`, on every fix, in Java |
| Trip state | `SharedPreferences` (survives the process being killed) |
| Alarm | `AlarmRinger` — looping `MediaPlayer` on the alarm stream + vibration + full-screen `AlarmActivity` |
| Staying alive | Exact `AlarmManager` wake-up every 2 min, `START_STICKY`, restart on boot and on swipe-away |

The WebView is now only used to pick a destination and to display progress. If Android
freezes or kills it mid-journey, nothing is lost.

---

## How to get the installable APK (free cloud build)

You don't need Android Studio or any big downloads. GitHub builds the APK for you for free.

### 1. Push this project to a GitHub repo
From this folder (`c:\travel reminder`):

```bash
git add .
git commit -m "Travel Reminder Android app"
```

Create an empty repo on github.com (private is fine), then:

```bash
git remote add origin https://github.com/<your-username>/travel-reminder.git
git branch -M main
git push -u origin main
```

### 2. Let GitHub build it
- Go to your repo → **Actions** tab.
- The **Build Android APK** workflow runs automatically on push (you can also
  click **Run workflow** to start it manually).
- Wait ~3–5 minutes for it to finish (green check).

### 3. Download the APK
- Open the finished workflow run.
- Under **Artifacts**, download **`travel-reminder-apk`** (a `.zip`).
- Unzip it to get **`app-debug.apk`**.

### 4. Install on your Android phone
- Copy `app-debug.apk` to your phone (USB, Google Drive, email to yourself, etc.).
- Tap it. Android will ask to **allow installing unknown apps** — allow it for your
  browser/file manager, then install.

---

## First-time setup on the phone

Open the app and look at the **Background reliability** checklist at the top of the
panel. It lists anything that would stop the alarm from ringing while locked, with a
button to fix each one:

- Phone location (GPS) switched off
- Location access not granted
- Location not set to **“Allow all the time”**
- Notifications blocked
- **Battery optimisation** still on — the big one on Xiaomi / Oppo / Vivo / Realme /
  Samsung, which kill background apps aggressively
- Full-screen lock-screen alarm not allowed (Android 14+)

When the list turns green it says *“Ready — the alarm will ring even with the phone
locked.”*

On heavily customised ROMs (MIUI, ColorOS, Funtouch, One UI) also turn on
**Autostart / Auto-launch** for Travel Reminder in the phone's own security app, and
lock the app in the recents screen. Android has no API for those, so they have to be
done by hand.

### Verify it before you rely on it

Tap **🔊 Test alarm**. That fires the *real* alarm, not a preview. Lock your phone and
confirm you get the loud ringtone, the vibration and the full-screen alarm over the
lock screen. Tap **Stop alarm** to end it.

---

## Using it

1. Your current location is detected as the starting point.
2. Search your destination (city/village) or tap the map to drop a pin.
3. Set how far before arrival you want the alert (e.g. 1 km).
4. Tap **Start journey**.
5. A persistent **“Travel Reminder is active”** notification appears — that means
   the background service is running. **You can now lock your phone or switch apps.**
6. When you come within your chosen distance, the **loud alarm** fires.
7. Tap **Stop** to end tracking (or **Stop alarm** on the alert).

> The alarm is your phone's alarm ringtone on a loop, on the alarm audio stream, so it
> plays at alarm volume even if the ringer is silent and the screen is off. It arrives
> with vibration and a full-screen alarm over the lock screen. It stops itself after
> 10 minutes if you never dismiss it.

---

## Updating the app later
Make changes, then:

```bash
git add .
git commit -m "update"
git push
```

GitHub rebuilds a new APK automatically. Download and reinstall it (it installs over
the old one since the app id is the same).

---

## Project layout
- `www/` — the web UI (map, search, progress display, reliability checklist).
- `android/app/src/main/java/com/tushar/travelreminder/` — the native half:
  - `ArrivalService` — foreground service: GPS, distance check, ongoing notification, watchdog.
  - `AlarmRinger` — the alarm sound, vibration and lock-screen notification.
  - `AlarmActivity` — full-screen alarm shown over the lock screen.
  - `Trip` — the journey, persisted in `SharedPreferences`.
  - `TravelReminderPlugin` — the Capacitor bridge the web UI talks to.
  - `ControlReceiver` / `BootReceiver` — notification buttons, Doze wake-ups, restart after reboot.
- `capacitor.config.json` — app id/name and `useLegacyBridge`.
- `.github/workflows/build-apk.yml` — the free cloud build that produces the APK.

## Building locally (optional, advanced)
If you ever want to build on your own PC instead of GitHub, you need **JDK 17**
(your system currently has JDK 24, which Android’s Gradle does not support) and the
**Android SDK** (platform 34 + build-tools). Then:

```bash
npm install
npx cap sync android
cd android
gradlew.bat assembleDebug
```

The APK lands in `android/app/build/outputs/apk/debug/app-debug.apk`.
