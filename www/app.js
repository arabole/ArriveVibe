"use strict";

const STORAGE_KEY = "travelReminderTrip";

// ---------- State ----------
const state = {
  start: null,            // { lat, lng, name } current location
  destination: null,      // { lat, lng, name }
  radiusKm: 1,            // alert distance
  watchId: null,          // geolocation watch handle
  pollTimer: null,        // backup GPS poll while backgrounded
  tracking: false,
  triggered: false,       // alarm already fired for this trip
  audioCtx: null,
  alarmTimer: null,
  vibrateTimer: null,
  wakeLock: null,
  userMarker: null,
  userCircle: null,
  swReg: null,
  bgWatcherId: null,      // native background-geolocation watcher id
  alarmNotifIds: [],      // scheduled native alarm notification ids
};

// ---------- Elements ----------
const el = {
  startName: document.getElementById("startName"),
  startCoords: document.getElementById("startCoords"),
  refreshLocBtn: document.getElementById("refreshLocBtn"),
  search: document.getElementById("searchInput"),
  searchBtn: document.getElementById("searchBtn"),
  results: document.getElementById("searchResults"),
  radius: document.getElementById("radiusInput"),
  radiusValue: document.getElementById("radiusValue"),
  destBox: document.getElementById("destinationBox"),
  destName: document.getElementById("destinationName"),
  destCoords: document.getElementById("destinationCoords"),
  startBtn: document.getElementById("startBtn"),
  stopBtn: document.getElementById("stopBtn"),
  testBtn: document.getElementById("testBtn"),
  distance: document.getElementById("distanceValue"),
  accuracy: document.getElementById("accuracyValue"),
  updated: document.getElementById("updatedValue"),
  status: document.getElementById("statusMsg"),
  pill: document.getElementById("trackingPill"),
  alarm: document.getElementById("alarmOverlay"),
  alarmText: document.getElementById("alarmText"),
  dismissBtn: document.getElementById("dismissBtn"),
  installHint: document.getElementById("installHint"),
};

// ---------- Native (Capacitor) integration ----------
// When running inside the installed Android app, we use native plugins so GPS
// keeps running via a foreground service even when the phone is locked or the
// app is minimized — the exact thing a browser tab cannot do.
const IS_NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
let BackgroundGeolocation = null;
let LocalNotifications = null;
if (window.Capacitor && typeof window.Capacitor.registerPlugin === "function") {
  try { BackgroundGeolocation = window.Capacitor.registerPlugin("BackgroundGeolocation"); } catch (e) {}
  try { LocalNotifications = window.Capacitor.registerPlugin("LocalNotifications"); } catch (e) {}
}

// Adapt a native location object into the shape onPosition() expects.
function handleNativeLocation(location, error) {
  if (error) {
    if (error.code === "NOT_AUTHORIZED") {
      setStatus('Location permission is required. Please allow location access (ideally "Allow all the time") in Settings.');
      if (BackgroundGeolocation && BackgroundGeolocation.openSettings) BackgroundGeolocation.openSettings();
    } else {
      setStatus("Location error: " + (error.message || error.code || "unknown"));
    }
    return;
  }
  if (!location) return;
  onPosition({
    coords: {
      latitude: location.latitude,
      longitude: location.longitude,
      accuracy: location.accuracy,
    },
  });
}

// One-shot native location fix (used to set the starting point).
function nativeGetCurrentPosition(cb) {
  if (!BackgroundGeolocation) return;
  let done = false;
  let id = null;
  const finish = (loc, err) => {
    if (done) return;
    done = true;
    if (id) BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
    cb(loc, err);
  };
  BackgroundGeolocation.addWatcher({ requestPermissions: true, stale: true }, (loc, err) => {
    if (loc) finish(loc, null);
    else if (err) finish(null, err);
  }).then((wid) => {
    id = wid;
    setTimeout(() => finish(null, { code: "TIMEOUT", message: "timed out" }), 20000);
  }).catch(() => {});
}

async function ensureNotifPermission() {
  if (!LocalNotifications) return;
  try {
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== "granted") await LocalNotifications.requestPermissions();
  } catch (e) {}
}

// ---------- Map ----------
const map = L.map("map", { zoomControl: true }).setView([20.5937, 78.9629], 5); // India default
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);

let destMarker = null;
let startMarker = null;
let routeLine = null;

// ---------- Helpers ----------
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // km
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function fmtDistance(km) {
  if (km == null) return "—";
  if (km < 1) return Math.round(km * 1000) + " m";
  return km.toFixed(2) + " km";
}

function setStatus(msg) {
  el.status.textContent = msg || "";
}

function saveTrip() {
  try {
    if (!state.tracking || !state.destination) {
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        destination: state.destination,
        radiusKm: state.radiusKm,
        triggered: state.triggered,
        savedAt: Date.now(),
      })
    );
  } catch (e) { /* storage full / private mode */ }
}

function loadTrip() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !data.destination) return null;
    // Ignore trips older than 24h
    if (data.savedAt && Date.now() - data.savedAt > 24 * 60 * 60 * 1000) {
      localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return data;
  } catch (e) {
    return null;
  }
}

function clearTrip() {
  try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
}

async function postToSW(message) {
  try {
    const reg = state.swReg || (await navigator.serviceWorker?.ready);
    if (reg?.active) reg.active.postMessage(message);
  } catch (e) { /* SW unavailable */ }
}

function setDestination(lat, lng, name) {
  state.destination = { lat, lng, name: name || "Custom location" };
  el.destBox.hidden = false;
  el.destName.textContent = state.destination.name;
  el.destCoords.textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  el.startBtn.disabled = false;

  if (destMarker) destMarker.remove();
  destMarker = L.marker([lat, lng], { title: state.destination.name }).addTo(map);
  destMarker.bindPopup(state.destination.name).openPopup();

  drawRoute();
}

// Draw a line between starting point and destination, and fit both in view.
function drawRoute() {
  if (routeLine) { routeLine.remove(); routeLine = null; }
  if (state.start && state.destination) {
    const a = [state.start.lat, state.start.lng];
    const b = [state.destination.lat, state.destination.lng];
    routeLine = L.polyline([a, b], { color: "#38bdf8", weight: 3, dashArray: "6 8" }).addTo(map);
    map.fitBounds(L.latLngBounds([a, b]).pad(0.3));
  } else if (state.destination) {
    map.setView([state.destination.lat, state.destination.lng], 13);
  }
}

// Set the starting point (current location), with optional reverse-geocoded name.
async function setStart(lat, lng) {
  state.start = { lat, lng, name: "Your current location" };
  el.startCoords.textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  el.startName.textContent = "Your current location";

  if (startMarker) startMarker.remove();
  startMarker = L.circleMarker([lat, lng], {
    radius: 8, color: "#22c55e", fillColor: "#22c55e", fillOpacity: 0.9,
  }).addTo(map).bindPopup("You are here");

  if (!state.destination) map.setView([lat, lng], 13);
  drawRoute();

  // best-effort: turn coords into a readable place name
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    const data = await res.json();
    if (data && data.display_name) {
      const short = data.display_name.split(",").slice(0, 3).join(", ");
      state.start.name = short;
      el.startName.textContent = short;
    }
  } catch (e) { /* keep generic label */ }
}

function detectStart() {
  if (IS_NATIVE && BackgroundGeolocation) {
    el.startName.textContent = "Detecting your location…";
    nativeGetCurrentPosition((loc, err) => {
      if (loc) {
        setStart(loc.latitude, loc.longitude);
      } else {
        el.startName.textContent = "Couldn't get location — allow access & retry";
        setStatus('Location permission is required. Please allow it in Settings.');
      }
    });
    return;
  }
  if (!("geolocation" in navigator)) {
    el.startName.textContent = "Location not supported on this browser";
    return;
  }
  el.startName.textContent = "Detecting your location…";
  navigator.geolocation.getCurrentPosition(
    (pos) => setStart(pos.coords.latitude, pos.coords.longitude),
    (err) => {
      el.startName.textContent = "Couldn't get location — allow access & retry";
      onError(err);
    },
    { enableHighAccuracy: true, timeout: 12000 }
  );
}

// ---------- Search (OpenStreetMap Nominatim) ----------
async function doSearch() {
  const q = el.search.value.trim();
  if (!q) return;
  setStatus("Searching…");
  el.results.hidden = true;
  try {
    const url =
      "https://nominatim.openstreetmap.org/search?format=json&limit=6&q=" +
      encodeURIComponent(q);
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    const data = await res.json();
    if (!data.length) {
      setStatus("No places found. Try a different name, or tap the map.");
      return;
    }
    el.results.innerHTML = "";
    data.forEach((place) => {
      const li = document.createElement("li");
      li.textContent = place.display_name;
      li.addEventListener("click", () => {
        setDestination(parseFloat(place.lat), parseFloat(place.lon), place.display_name);
        el.results.hidden = true;
        el.search.value = place.display_name.split(",")[0];
        setStatus("");
      });
      el.results.appendChild(li);
    });
    el.results.hidden = false;
    setStatus("");
  } catch (err) {
    setStatus("Search failed (network?). You can tap the map instead.");
  }
}

// ---------- Alarm ----------
function startBeep() {
  try {
    state.audioCtx = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const ctx = state.audioCtx;
    if (ctx.state === "suspended") ctx.resume();

    const beep = () => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "square";
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.4, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.5);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.5);
    };
    beep();
    state.alarmTimer = setInterval(beep, 800);
  } catch (e) {
    /* audio not supported */
  }

  if (navigator.vibrate) {
    navigator.vibrate([400, 200, 400, 200, 400]);
    state.vibrateTimer = setInterval(() => navigator.vibrate([400, 200, 400]), 2000);
  }
}

function stopBeep() {
  if (state.alarmTimer) clearInterval(state.alarmTimer);
  if (state.vibrateTimer) clearInterval(state.vibrateTimer);
  state.alarmTimer = null;
  state.vibrateTimer = null;
  if (navigator.vibrate) navigator.vibrate(0);
}

// Native loud alarm: schedule a burst of high-importance notifications (with
// sound + vibration) into the near future. Scheduling several ahead of time
// means the OS keeps alerting even if the WebView's JS is asleep while locked.
async function fireNativeAlarm(distanceKm) {
  if (!LocalNotifications) return;
  try {
    await ensureNotifPermission();
    await LocalNotifications.createChannel({
      id: "arrival-alarm",
      name: "Arrival Alarm",
      description: "Loud alarm when you reach your stop",
      importance: 5,
      visibility: 1,
      vibration: true,
      lights: true,
    });
    const name = state.destination.name;
    const body = `You're within ${fmtDistance(distanceKm)} of ${name}. Time to get ready!`;
    const base = Date.now();
    const notifs = [];
    state.alarmNotifIds = [];
    for (let i = 0; i < 20; i++) {
      const id = 30001 + i;
      state.alarmNotifIds.push(id);
      notifs.push({
        id,
        title: "⏰ Almost at your stop!",
        body,
        channelId: "arrival-alarm",
        schedule: { at: new Date(base + i * 3000) },
        autoCancel: true,
      });
    }
    await LocalNotifications.schedule({ notifications: notifs });
  } catch (e) { /* notifications unavailable */ }
}

function triggerAlarm(distanceKm) {
  if (state.triggered) return;
  state.triggered = true;
  saveTrip();

  const name = state.destination.name;
  const body = `You're within ${fmtDistance(distanceKm)} of ${name}.`;
  el.alarmText.textContent = `You are within ${fmtDistance(distanceKm)} of ${name}. Time to get ready!`;
  el.alarm.hidden = false;
  startBeep();

  if (IS_NATIVE) fireNativeAlarm(distanceKm);

  // Service Worker notification survives better when the tab is minimized
  postToSW({
    type: "SHOW_ALARM",
    title: "Almost at your stop!",
    body,
  });

  // Also try a page-level notification as a fallback
  if ("Notification" in window && Notification.permission === "granted") {
    try {
      new Notification("Almost at your stop!", {
        body,
        tag: "travel-alarm",
        requireInteraction: true,
      });
    } catch (e) { /* ignore */ }
  }
}

function dismissAlarm() {
  el.alarm.hidden = true;
  stopBeep();
  postToSW({ type: "CLEAR_NOTIFICATIONS" });
  if (IS_NATIVE && LocalNotifications && state.alarmNotifIds.length) {
    LocalNotifications.cancel({
      notifications: state.alarmNotifIds.map((id) => ({ id })),
    }).catch(() => {});
    state.alarmNotifIds = [];
  }
}

// ---------- Wake Lock (keeps screen/process alive longer while tracking) ----------
async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
    state.wakeLock.addEventListener("release", () => {
      state.wakeLock = null;
    });
  } catch (e) {
    /* not allowed / unsupported */
  }
}

async function releaseWakeLock() {
  try {
    if (state.wakeLock) await state.wakeLock.release();
  } catch (e) { /* ignore */ }
  state.wakeLock = null;
}

// ---------- Tracking ----------
function onPosition(pos) {
  const { latitude, longitude, accuracy } = pos.coords;

  // update user marker
  if (!state.userMarker) {
    state.userMarker = L.circleMarker([latitude, longitude], {
      radius: 8, color: "#38bdf8", fillColor: "#38bdf8", fillOpacity: 0.9,
    }).addTo(map);
  } else {
    state.userMarker.setLatLng([latitude, longitude]);
  }

  el.accuracy.textContent = accuracy ? Math.round(accuracy) + " m" : "—";
  el.updated.textContent = new Date().toLocaleTimeString();

  if (!state.destination) return;
  const d = haversineKm(latitude, longitude, state.destination.lat, state.destination.lng);
  el.distance.textContent = fmtDistance(d);

  // Keep the persistent "tracking" notification refreshed with distance
  if (state.tracking && !state.triggered) {
    postToSW({
      type: "SHOW_TRACKING",
      title: "Travel Reminder is active",
      body: `${fmtDistance(d)} left · alert at ${state.radiusKm.toFixed(1)} km`,
    });
  }

  if (!state.triggered && d <= state.radiusKm) {
    triggerAlarm(d);
  }
}

function onError(err) {
  const msgs = {
    1: "Location permission denied. Please allow location access and retry.",
    2: "Location unavailable. Check your GPS / network.",
    3: "Location request timed out. Retrying…",
  };
  setStatus(msgs[err.code] || "Location error.");
}

function pollOnce() {
  if (!state.tracking) return;
  if (IS_NATIVE) return; // native watcher already delivers updates in background
  navigator.geolocation.getCurrentPosition(onPosition, onError, {
    enableHighAccuracy: true,
    maximumAge: 10000,
    timeout: 15000,
  });
}

function startGpsWatch() {
  // Native path: a single background watcher backed by a foreground service.
  // This is what keeps GPS alive when the screen is locked / app minimized.
  if (IS_NATIVE && BackgroundGeolocation) {
    if (state.bgWatcherId) return; // already watching — don't add duplicates
    BackgroundGeolocation.addWatcher(
      {
        backgroundMessage: "Tracking your journey — you'll be alarmed near your stop.",
        backgroundTitle: "Travel Reminder is active",
        requestPermissions: true,
        stale: false,
        distanceFilter: 20,
      },
      handleNativeLocation
    ).then((id) => {
      state.bgWatcherId = id;
    }).catch(() => {
      setStatus("Could not start background tracking. Please allow location permission.");
    });
    return;
  }

  if (state.watchId != null) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }
  state.watchId = navigator.geolocation.watchPosition(onPosition, onError, {
    enableHighAccuracy: true,
    maximumAge: 5000,
    timeout: 20000,
  });

  // Backup poll: mobile browsers often throttle watchPosition when minimized
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollOnce, 15000);
}

// Re-establish everything after the app was backgrounded, frozen, or discarded.
// Mobile browsers suspend JS timers + the GPS watch while minimized, so when we
// come back we must rebuild the watch, timer, wake lock and audio from scratch,
// then take a fresh fix and check whether we already arrived.
function resumeTracking() {
  if (!state.tracking) return;

  // On native, the foreground-service watcher never dies while tracking, so we
  // just make sure it exists and let it keep delivering updates. No need to
  // rebuild timers / wake locks / audio like the browser does.
  if (IS_NATIVE) {
    startGpsWatch();
    if (state.triggered) {
      el.alarm.hidden = false;
      startBeep();
    }
    return;
  }

  // Revive a possibly-dead GPS watch + backup poll timer.
  startGpsWatch();

  // Re-acquire the wake lock (it is auto-released when the page hides).
  requestWakeLock();

  // Resume the audio context so the alarm can sound again after suspension.
  if (state.audioCtx && state.audioCtx.state === "suspended") {
    state.audioCtx.resume().catch(() => {});
  }

  // Refresh the persistent notification.
  if (!state.triggered) {
    postToSW({
      type: "SHOW_TRACKING",
      title: "Travel Reminder is active",
      body: "Back online — checking your location…",
    });
  }

  // Force an immediate fresh fix (bypass cache) and re-check distance.
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      onPosition(pos);
      // If the alarm already fired while we were away, make sure it is showing.
      if (state.triggered) {
        el.alarm.hidden = false;
        startBeep();
      }
    },
    onError,
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
  );
}

async function startTracking(fromRestore) {
  if (!state.destination) {
    setStatus("Set a destination first.");
    return;
  }
  if (!("geolocation" in navigator)) {
    setStatus("Geolocation is not supported on this device/browser.");
    return;
  }

  // ask notification permission (needed for background alerts)
  if (IS_NATIVE) {
    await ensureNotifPermission();
  } else {
    if ("Notification" in window && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch (e) {}
    }
    if ("Notification" in window && Notification.permission !== "granted") {
      setStatus("Please allow notifications so the alarm can wake you when the app is minimized.");
    }
  }

  // unlock audio on user gesture
  try {
    state.audioCtx = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  } catch (e) {}

  if (!fromRestore) state.triggered = false;
  state.tracking = true;
  el.startBtn.hidden = true;
  el.stopBtn.hidden = false;
  el.pill.textContent = "Live tracking";
  el.pill.className = "pill pill--live";
  setStatus(
    IS_NATIVE
      ? "Tracking active. GPS keeps running in the background — you can lock your phone or switch apps. Keep the \"Travel Reminder is active\" notification; the alarm will fire when you're near your stop."
      : "Tracking active. For reliable alerts, keep this app open with the screen on. " +
        "If you minimize it, phone browsers pause GPS — reopen the app and it instantly re-checks your location and alarms if you've arrived."
  );

  saveTrip();
  await requestWakeLock();
  startGpsWatch();
  pollOnce();

  postToSW({
    type: "SHOW_TRACKING",
    title: "Travel Reminder is active",
    body: "Watching your location. Leave this notification until you arrive.",
  });
}

function stopTracking() {
  if (IS_NATIVE && BackgroundGeolocation && state.bgWatcherId) {
    BackgroundGeolocation.removeWatcher({ id: state.bgWatcherId }).catch(() => {});
    state.bgWatcherId = null;
  }
  if (state.watchId != null) navigator.geolocation.clearWatch(state.watchId);
  state.watchId = null;
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.tracking = false;
  el.startBtn.hidden = false;
  el.stopBtn.hidden = true;
  el.pill.textContent = "Idle";
  el.pill.className = "pill pill--idle";
  setStatus("Tracking stopped.");
  clearTrip();
  releaseWakeLock();
  dismissAlarm();
  postToSW({ type: "CLEAR_NOTIFICATIONS" });
}

async function restoreTripIfNeeded() {
  const saved = loadTrip();
  if (!saved) return;

  setDestination(saved.destination.lat, saved.destination.lng, saved.destination.name);
  state.radiusKm = saved.radiusKm || 1;
  el.radius.value = state.radiusKm;
  el.radiusValue.textContent = state.radiusKm.toFixed(1);
  state.triggered = !!saved.triggered;

  setStatus("Resuming your journey…");
  await startTracking(true);

  if (state.triggered) {
    el.alarmText.textContent = `You were near ${saved.destination.name}. Check if you've arrived!`;
    el.alarm.hidden = false;
  }
}

// ---------- Visibility / lifecycle ----------
// Mobile browsers freeze/suspend the page (timers + GPS watch) when minimized and
// may fully discard it. We save state whenever we go away, and fully rebuild
// tracking whenever we come back, from any of the lifecycle entry points below.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    resumeTracking();
  } else {
    // Going into the background — persist so we can auto-resume on reopen.
    if (state.tracking) saveTrip();
  }
});

// Fired when navigating back to a page restored from the bfcache.
window.addEventListener("pageshow", resumeTracking);

// Window regained focus (e.g. switched back to the browser/app).
window.addEventListener("focus", resumeTracking);

// Persist state right before the page is hidden/unloaded.
window.addEventListener("pagehide", () => {
  if (state.tracking) saveTrip();
});

// Page Lifecycle API: 'resume' fires when a frozen/discarded page is brought back.
document.addEventListener("resume", resumeTracking);
document.addEventListener("freeze", () => {
  if (state.tracking) saveTrip();
});

// ---------- Service Worker ----------
async function registerServiceWorker() {
  if (IS_NATIVE) return; // native app uses a real foreground service instead
  if (!("serviceWorker" in navigator)) return;
  try {
    state.swReg = await navigator.serviceWorker.register("./sw.js");
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data || {};
      if (data.type === "NOTIFICATION_CLICK") {
        if (data.tag === "travel-alarm" || state.triggered) {
          el.alarm.hidden = false;
          startBeep();
        }
        if (state.tracking) pollOnce();
      }
    });
  } catch (e) {
    console.warn("Service worker registration failed", e);
  }
}

// ---------- Events ----------
el.searchBtn.addEventListener("click", doSearch);
el.search.addEventListener("keydown", (e) => {
  if (e.key === "Enter") doSearch();
});

el.radius.addEventListener("input", () => {
  state.radiusKm = parseFloat(el.radius.value);
  el.radiusValue.textContent = state.radiusKm.toFixed(1);
  if (state.tracking) saveTrip();
});

map.on("click", (e) => {
  setDestination(e.latlng.lat, e.latlng.lng, "Pinned location");
  el.search.value = "";
  el.results.hidden = true;
});

el.startBtn.addEventListener("click", () => startTracking(false));
el.stopBtn.addEventListener("click", stopTracking);
el.dismissBtn.addEventListener("click", dismissAlarm);
el.testBtn.addEventListener("click", () => {
  el.alarmText.textContent = "This is a test alarm. Your real alarm will sound like this.";
  el.alarm.hidden = false;
  startBeep();
});

el.refreshLocBtn.addEventListener("click", detectStart);

// ---------- Boot ----------
(async function boot() {
  if (IS_NATIVE && el.installHint) {
    el.installHint.innerHTML =
      "<strong>Background GPS is on.</strong> Set a destination and tap " +
      "<strong>Start journey</strong>. You can lock your phone or switch apps — " +
      "tracking continues via the ongoing notification. For best reliability, allow " +
      "location <strong>\"all the time\"</strong> and disable battery optimization for this app.";
  }
  await registerServiceWorker();
  detectStart();
  // Small delay so map/start UI settle before restoring
  setTimeout(() => restoreTripIfNeeded(), 600);
})();
