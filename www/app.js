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
  swReg: null,
  nativeSyncTimer: null,  // periodic getState() poll while the app is on screen
  nativeHealth: null,     // last reported background-reliability report
  radiusFromNative: false,
};

// Search results carry the full "Street, Area, City, District, State, Country"
// name, which is unreadable in a notification.
function shortName(name) {
  if (!name) return "your destination";
  return name.split(",").slice(0, 2).join(",").trim();
}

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
  eta: document.getElementById("etaValue"),
  accuracy: document.getElementById("accuracyValue"),
  updated: document.getElementById("updatedValue"),
  status: document.getElementById("statusMsg"),
  pill: document.getElementById("trackingPill"),
  alarm: document.getElementById("alarmOverlay"),
  alarmText: document.getElementById("alarmText"),
  dismissBtn: document.getElementById("dismissBtn"),
  installHint: document.getElementById("installHint"),
  setupBox: document.getElementById("setupBox"),
  setupList: document.getElementById("setupList"),
};

// ---------- Native (Capacitor) integration ----------
// Inside the installed Android app every part of the journey — GPS, the distance
// check and the alarm — runs in a native foreground service. Android freezes this
// WebView as soon as the screen turns off, so nothing below may be on the critical
// path: this code only sets the trip up and displays progress while it is visible.
function isNativeApp() {
  try {
    const cap = window.Capacitor;
    if (!cap) return false;
    if (typeof cap.isNativePlatform === "function") return !!cap.isNativePlatform();
    if (typeof cap.isNative === "boolean") return cap.isNative;
    return cap.getPlatform && cap.getPlatform() === "android";
  } catch (e) {
    return false;
  }
}

const IS_NATIVE = isNativeApp();

function bindTravelReminder() {
  const cap = window.Capacitor;
  if (!cap) return null;
  try {
    if (cap.Plugins && cap.Plugins.TravelReminder) return cap.Plugins.TravelReminder;
    if (typeof cap.registerPlugin === "function") {
      return cap.registerPlugin("TravelReminder");
    }
  } catch (e) {
    console.warn("TravelReminder plugin bind failed", e);
  }
  return null;
}

let TravelReminder = bindTravelReminder();

/** Re-bind if Capacitor finished injecting after the first script pass. */
function ensureTravelReminder() {
  if (TravelReminder) return TravelReminder;
  TravelReminder = bindTravelReminder();
  return TravelReminder;
}

// ---------- Map ----------
// Leaflet is bundled under www/vendor so the UI still loads offline / without CDN.
let map = null;
let destMarker = null;
let startMarker = null;
let routeLine = null;
try {
  if (typeof L !== "undefined") {
    map = L.map("map", { zoomControl: true }).setView([20.5937, 78.9629], 5); // India default
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
  }
} catch (e) {
  console.warn("Map failed to initialise", e);
}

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
  if (km == null || Number.isNaN(km) || km < 0) return "—";
  if (km < 1) return Math.round(km * 1000) + " m";
  return km.toFixed(2) + " km";
}

function fmtEta(seconds) {
  if (seconds == null || seconds < 0 || !Number.isFinite(seconds)) return "—";
  const total = Math.round(seconds);
  if (total < 60) return "< 1 min";
  const mins = Math.round(total / 60);
  if (mins < 60) return mins + " min";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function setStatus(msg) {
  el.status.textContent = msg || "";
}

function saveTrip() {
  if (IS_NATIVE && ensureTravelReminder()) return; // the native service owns the trip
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
  if (IS_NATIVE && ensureTravelReminder()) return;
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

  if (map && typeof L !== "undefined") {
    if (destMarker) destMarker.remove();
    destMarker = L.marker([lat, lng], { title: state.destination.name }).addTo(map);
    destMarker.bindPopup(state.destination.name).openPopup();
  }

  drawRoute();
}

// Draw a line between starting point and destination, and fit both in view.
function drawRoute() {
  if (!map || typeof L === "undefined") return;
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

  if (map && typeof L !== "undefined") {
    if (startMarker) startMarker.remove();
    startMarker = L.circleMarker([lat, lng], {
      radius: 8, color: "#22c55e", fillColor: "#22c55e", fillOpacity: 0.9,
    }).addTo(map).bindPopup("You are here");
    if (!state.destination) map.setView([lat, lng], 13);
  }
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

async function detectStart() {
  const plugin = ensureTravelReminder();
  if (IS_NATIVE && plugin) {
    el.startName.textContent = "Detecting your location…";
    try {
      const granted = await plugin.requestLocationPermission();
      if (!granted.health.location) {
        el.startName.textContent = "Location access is off — tap to allow";
        setStatus("Travel Reminder needs location access to track your journey.");
        return;
      }
      const loc = await plugin.getCurrentPosition();
      setStart(loc.lat, loc.lng);
      setStatus("");
    } catch (err) {
      el.startName.textContent = "Couldn't get location — check GPS & retry";
      setStatus((err && err.message) || "Could not get a location fix.");
    }
    refreshNativeState();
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

// ---------- Alarm (browser fallback only; the app rings natively) ----------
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

function showAlarmOverlay(distanceKm, name) {
  el.alarmText.textContent =
    `You are within ${fmtDistance(distanceKm)} of ${name}. Time to get ready!`;
  el.alarm.hidden = false;
}

function triggerAlarm(distanceKm) {
  if (state.triggered) return;
  state.triggered = true;
  saveTrip();

  const name = state.destination.name;
  const body = `You're within ${fmtDistance(distanceKm)} of ${name}.`;
  showAlarmOverlay(distanceKm, name);
  startBeep();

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
  const plugin = ensureTravelReminder();
  if (IS_NATIVE && plugin) {
    plugin.stopAlarm().then(applyNativeState).catch(() => {});
    return;
  }
  postToSW({ type: "CLEAR_NOTIFICATIONS" });
}

// ---------- Wake Lock (browser fallback only) ----------
async function requestWakeLock() {
  if (IS_NATIVE && ensureTravelReminder()) return; // the service holds a real CPU wake lock instead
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
function updateUserMarker(lat, lng) {
  if (!map || typeof L === "undefined") return;
  if (!state.userMarker) {
    state.userMarker = L.circleMarker([lat, lng], {
      radius: 8, color: "#38bdf8", fillColor: "#38bdf8", fillOpacity: 0.9,
    }).addTo(map);
  } else {
    state.userMarker.setLatLng([lat, lng]);
  }
}

/** Paint distance / accuracy / time from a known lat/lng (start or live fix). */
function paintStats(lat, lng, accuracy, speed) {
  updateUserMarker(lat, lng);
  if (typeof accuracy === "number" && accuracy >= 0) {
    el.accuracy.textContent = Math.round(accuracy) + " m";
  }
  el.updated.textContent = new Date().toLocaleTimeString();
  if (!state.destination) return null;
  const d = haversineKm(lat, lng, state.destination.lat, state.destination.lng);
  el.distance.textContent = fmtDistance(d);
  if (el.eta) el.eta.textContent = fmtEta(speed >= 0.8 ? (d * 1000) / speed : -1);
  return d;
}

/** Instant stats from the already-detected starting point so cards aren't blank. */
function paintInitialStats() {
  if (!state.destination || !state.start) return;
  paintStats(state.start.lat, state.start.lng, null, -1);
}

function onPosition(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  const speed = pos.coords && typeof pos.coords.speed === "number" ? pos.coords.speed : -1;
  const d = paintStats(latitude, longitude, accuracy, speed);

  // Keep the persistent "tracking" notification refreshed with distance
  if (state.tracking && !state.triggered && d != null) {
    postToSW({
      type: "SHOW_TRACKING",
      title: "Travel Reminder is active",
      body: `${fmtDistance(d)} left · alert at ${state.radiusKm.toFixed(1)} km`,
    });
  }

  if (d != null && !state.triggered && d <= state.radiusKm) {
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
  // Prefer the native service when the plugin is bound; otherwise keep the UI alive.
  if (!state.tracking || (IS_NATIVE && ensureTravelReminder())) return;
  navigator.geolocation.getCurrentPosition(onPosition, onError, {
    enableHighAccuracy: true,
    maximumAge: 10000,
    timeout: 15000,
  });
}

function startGpsWatch() {
  // Only skip browser GPS when the native plugin is actually driving the trip.
  // Previously IS_NATIVE alone returned here even when TravelReminder failed to
  // bind, which left Live tracking on with every stat stuck on "—".
  if (IS_NATIVE && ensureTravelReminder()) return;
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

// ---------- Native state sync ----------
// Everything below is display only. The native service has already done the work
// by the time we read it, which is why locking the phone no longer matters.
function setTrackingUi(active) {
  state.tracking = active;
  el.startBtn.hidden = active;
  el.stopBtn.hidden = !active;
  el.pill.textContent = active ? "Live tracking" : "Idle";
  el.pill.className = active ? "pill pill--live" : "pill pill--idle";
}

function applyNativeState(s) {
  if (!s) return;

  if (s.destination && (!state.destination
      || Math.abs(state.destination.lat - s.destination.lat) > 1e-7
      || Math.abs(state.destination.lng - s.destination.lng) > 1e-7)) {
    setDestination(s.destination.lat, s.destination.lng, s.destination.name);
  }

  // Adopt the running trip's radius once on load; after that the slider is the
  // source of truth so a poll can't yank it back while the user is dragging it.
  if (s.active && !state.radiusFromNative && typeof s.radiusKm === "number") {
    state.radiusFromNative = true;
    state.radiusKm = s.radiusKm;
    el.radius.value = s.radiusKm;
    el.radiusValue.textContent = s.radiusKm.toFixed(1);
  }
  if (!s.active) state.radiusFromNative = false;

  setTrackingUi(!!s.active);

  if (typeof s.lat === "number" && typeof s.lng === "number") updateUserMarker(s.lat, s.lng);
  if (typeof s.distanceKm === "number") {
    el.distance.textContent = fmtDistance(s.distanceKm);
  } else if (s.active) {
    // Prefer an instant estimate from the starting point over a blank card.
    if (state.start && state.destination) paintInitialStats();
    else el.distance.textContent = "Getting GPS…";
  }
  if (el.eta) {
    el.eta.textContent = s.active
      ? fmtEta(typeof s.etaSeconds === "number" ? s.etaSeconds : -1)
      : "—";
  }
  if (typeof s.accuracy === "number" && s.accuracy >= 0) {
    el.accuracy.textContent = Math.round(s.accuracy) + " m";
  }
  if (s.updatedAt) el.updated.textContent = new Date(s.updatedAt).toLocaleTimeString();

  state.triggered = !!s.triggered;
  if (s.triggered) {
    // The native alarm is already sounding; the overlay is just the on-screen half.
    showAlarmOverlay(s.distanceKm, s.destination ? s.destination.name : "your destination");
  } else if (!s.ringing) {
    el.alarm.hidden = true;
  }

  if (s.health) renderHealth(s.health);
}

async function refreshNativeState() {
  const plugin = ensureTravelReminder();
  if (!IS_NATIVE || !plugin) return;
  try {
    applyNativeState(await plugin.getState());
  } catch (e) {
    console.warn("getState failed", e);
  }
}

function startNativeSync() {
  if (!IS_NATIVE || !ensureTravelReminder()) return;
  if (state.nativeSyncTimer) clearInterval(state.nativeSyncTimer);
  // Events cover the normal case; this poll catches anything missed while the
  // WebView was frozen in the background.
  state.nativeSyncTimer = setInterval(() => {
    if (document.visibilityState === "visible") refreshNativeState();
  }, 1000);
}

// ---------- Background reliability checklist ----------
const HEALTH_ITEMS = [
  {
    key: "locationServices",
    label: "Phone location (GPS) is switched off",
    action: "Turn on",
    run: () => ensureTravelReminder().openLocationSettings(),
  },
  {
    key: "location",
    label: "Location access is not granted",
    action: "Allow",
    run: () => ensureTravelReminder().requestLocationPermission(),
  },
  {
    key: "backgroundLocation",
    label: "Location is not set to “Allow all the time”",
    action: "Fix",
    run: () => ensureTravelReminder().requestBackgroundLocationPermission()
      .catch(() => ensureTravelReminder().openAppSettings()),
  },
  {
    key: "notifications",
    label: "Notifications are blocked — you won’t see the alarm",
    action: "Allow",
    run: () => ensureTravelReminder().requestNotificationPermission(),
  },
  {
    key: "batteryUnrestricted",
    label: "Battery optimisation can kill tracking while locked",
    action: "Fix",
    run: () => ensureTravelReminder().requestIgnoreBatteryOptimizations(),
  },
  {
    key: "fullScreenAlarm",
    label: "Full-screen alarm on the lock screen is not allowed",
    action: "Allow",
    run: () => ensureTravelReminder().openFullScreenIntentSettings(),
  },
];

function renderHealth(health) {
  if (!IS_NATIVE || !el.setupBox || !health) return;
  state.nativeHealth = health;

  const problems = HEALTH_ITEMS.filter((item) => health[item.key] === false);
  el.setupList.innerHTML = "";

  if (!problems.length) {
    const li = document.createElement("li");
    li.className = "setup-ok";
    li.textContent = "Ready — the alarm will ring even with the phone locked.";
    el.setupList.appendChild(li);
    el.setupBox.hidden = false;
    return;
  }

  problems.forEach((item) => {
    const li = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = item.label;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn--ghost btn--small";
    btn.textContent = item.action;
    btn.addEventListener("click", async () => {
      try { await item.run(); } catch (e) { /* user dismissed the system dialog */ }
      setTimeout(refreshNativeState, 800);
    });
    li.appendChild(text);
    li.appendChild(btn);
    el.setupList.appendChild(li);
  });
  el.setupBox.hidden = false;
}

// ---------- Start / stop ----------
async function startNativeTracking() {
  const plugin = ensureTravelReminder();
  if (!plugin) return false;

  let s;
  try {
    s = await plugin.requestLocationPermission();
  } catch (e) {
    setStatus("Location permission is required to track your journey.");
    return false;
  }
  if (!s || !s.health || !s.health.location) {
    setStatus("Location permission is required. Tap “Allow” in the checklist below.");
    if (s && s.health) renderHealth(s.health);
    return false;
  }
  if (!s.health.locationServices) {
    setStatus("Your phone's location (GPS) is switched off. Turn it on and try again.");
    renderHealth(s.health);
    return false;
  }

  // Start tracking FIRST. Waiting on notification / "Allow all the time" dialogs
  // previously hung Start journey on many phones, so distance never updated.
  try {
    s = await plugin.start({
      lat: state.destination.lat,
      lng: state.destination.lng,
      name: shortName(state.destination.name),
      radiusKm: state.radiusKm,
    });
  } catch (e) {
    setStatus("Could not start tracking: " + ((e && e.message) || "unknown error"));
    return false;
  }

  paintInitialStats();
  applyNativeState(s);
  setTrackingUi(true);
  startNativeSync();
  refreshNativeState();
  setStatus(
    "Tracking active. Distance updates below. You can lock the phone — " +
    "the alarm still rings when you get close."
  );

  // Best-effort extras; never block the journey on these.
  plugin.requestNotificationPermission().then(applyNativeState).catch(() => {});
  plugin.requestBackgroundLocationPermission().then(applyNativeState).catch(() => {});
  return true;
}

async function startTracking(fromRestore) {
  if (!state.destination) {
    setStatus("Set a destination first.");
    return;
  }

  if (IS_NATIVE && ensureTravelReminder()) {
    const ok = await startNativeTracking();
    if (ok) return;
    // Fall through to on-screen GPS so the stats cards still update.
  }

  if (!("geolocation" in navigator)) {
    setStatus("Geolocation is not supported on this device/browser.");
    return;
  }

  // ask notification permission (needed for background alerts)
  if ("Notification" in window && Notification.permission === "default") {
    try { await Notification.requestPermission(); } catch (e) {}
  }
  if ("Notification" in window && Notification.permission !== "granted") {
    setStatus("Please allow notifications so the alarm can wake you when the app is minimized.");
  }

  // unlock audio on user gesture
  try {
    state.audioCtx = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  } catch (e) {}

  if (!fromRestore) state.triggered = false;
  setTrackingUi(true);
  paintInitialStats();

  if (IS_NATIVE && !ensureTravelReminder()) {
    setStatus(
      "Native tracking plugin did not load — distance still updates on screen, " +
      "but background alarms need a reinstall. Keep this page open for now."
    );
  } else {
    setStatus(
      "Tracking active. For reliable alerts, keep this page open with the screen on. " +
      "If you minimize it, phone browsers pause GPS — reopen the page and it instantly " +
      "re-checks your location and alarms if you've arrived."
    );
  }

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

async function stopTracking() {
  const plugin = ensureTravelReminder();
  if (IS_NATIVE && plugin) {
    el.alarm.hidden = true;
    try {
      applyNativeState(await plugin.stop());
    } catch (e) { /* already stopped */ }
    setStatus("Tracking stopped.");
    return;
  }

  if (state.watchId != null) navigator.geolocation.clearWatch(state.watchId);
  state.watchId = null;
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  setTrackingUi(false);
  setStatus("Tracking stopped.");
  clearTrip();
  releaseWakeLock();
  dismissAlarm();
  postToSW({ type: "CLEAR_NOTIFICATIONS" });
}

// Re-establish everything after the app was backgrounded, frozen, or discarded.
function resumeTracking() {
  if (IS_NATIVE && ensureTravelReminder()) {
    // The service never stopped; just pull the latest numbers back into the UI.
    refreshNativeState();
    return;
  }
  if (!state.tracking) return;

  // Revive a possibly-dead GPS watch + backup poll timer.
  startGpsWatch();
  requestWakeLock();

  if (state.audioCtx && state.audioCtx.state === "suspended") {
    state.audioCtx.resume().catch(() => {});
  }

  if (!state.triggered) {
    postToSW({
      type: "SHOW_TRACKING",
      title: "Travel Reminder is active",
      body: "Back online — checking your location…",
    });
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      onPosition(pos);
      if (state.triggered) {
        el.alarm.hidden = false;
        startBeep();
      }
    },
    onError,
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
  );
}

async function restoreTripIfNeeded() {
  if (IS_NATIVE && ensureTravelReminder()) {
    await refreshNativeState();
    if (state.tracking) {
      startNativeSync();
      setStatus("Your journey is still being tracked in the background.");
    }
    return;
  }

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
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    resumeTracking();
  } else if (state.tracking) {
    saveTrip();
  }
});

window.addEventListener("pageshow", resumeTracking);
window.addEventListener("focus", resumeTracking);
window.addEventListener("pagehide", () => {
  if (state.tracking) saveTrip();
});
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
  if (!state.tracking) return;
  const plugin = ensureTravelReminder();
  if (IS_NATIVE && plugin) {
    plugin.updateRadius({ radiusKm: state.radiusKm }).catch(() => {});
  } else {
    saveTrip();
  }
});

if (map) {
  map.on("click", (e) => {
    setDestination(e.latlng.lat, e.latlng.lng, "Pinned location");
    el.search.value = "";
    el.results.hidden = true;
  });
}

el.startBtn.addEventListener("click", () => startTracking(false));
el.stopBtn.addEventListener("click", stopTracking);
el.dismissBtn.addEventListener("click", dismissAlarm);
el.testBtn.addEventListener("click", () => {
  const plugin = ensureTravelReminder();
  if (IS_NATIVE && plugin) {
    // Fires the real alarm, so the user can lock the phone and confirm it rings.
    plugin.testAlarm().catch(() => {});
    setStatus("Test alarm started — lock your phone to check it wakes you. Tap “Stop alarm” to end it.");
    el.alarmText.textContent = "This is a test of the real alarm. Tap Stop alarm to end it.";
    el.alarm.hidden = false;
    return;
  }
  el.alarmText.textContent = "This is a test alarm. Your real alarm will sound like this.";
  el.alarm.hidden = false;
  startBeep();
});

el.refreshLocBtn.addEventListener("click", detectStart);

// ---------- Boot ----------
(async function boot() {
  if (IS_NATIVE && el.installHint) {
    el.installHint.innerHTML =
      "<strong>Background tracking is native.</strong> GPS, the distance check and the " +
      "alarm all run in an Android foreground service, so you can lock the phone or " +
      "switch apps and the alarm will still ring. Clear the checklist above once and " +
      "you're set.";
  }

  // Capacitor sometimes finishes injecting after the first script pass — retry briefly.
  let plugin = ensureTravelReminder();
  if (IS_NATIVE && !plugin) {
    for (let i = 0; i < 10 && !plugin; i++) {
      await new Promise((r) => setTimeout(r, 100));
      plugin = ensureTravelReminder();
    }
  }
  if (IS_NATIVE && plugin) {
    plugin.addListener("state", applyNativeState);
    plugin.addListener("arrival", applyNativeState);
    startNativeSync();
  } else if (IS_NATIVE) {
    console.warn("TravelReminder native plugin unavailable after boot retries");
  }

  await registerServiceWorker();
  detectStart();
  // Small delay so map/start UI settle before restoring
  setTimeout(() => restoreTripIfNeeded(), 600);
})();
