package com.tushar.travelreminder;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Bridge between the web UI and the native tracking service.
 *
 * The UI uses this to set up a journey and to display progress, but it is never
 * required for the journey itself: once {@link #start} has handed the trip to
 * {@link ArrivalService}, the alarm fires whether or not this WebView is alive.
 */
@CapacitorPlugin(
        name = "TravelReminder",
        permissions = {
                @Permission(alias = "location", strings = {
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                }),
                @Permission(alias = "backgroundLocation", strings = {
                        Manifest.permission.ACCESS_BACKGROUND_LOCATION
                }),
                @Permission(alias = "notifications", strings = {
                        Manifest.permission.POST_NOTIFICATIONS
                })
        }
)
public class TravelReminderPlugin extends Plugin implements UpdateBus.Listener {

    private static final long ONE_SHOT_TIMEOUT_MS = 25_000L;

    private boolean visible = false;

    @Override
    public void load() {
        super.load();
        UpdateBus.register(this);
    }

    @Override
    protected void handleOnResume() {
        visible = true;
        super.handleOnResume();
    }

    @Override
    protected void handleOnPause() {
        visible = false;
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        UpdateBus.unregister(this);
        super.handleOnDestroy();
    }

    @Override
    public void onTripEvent(String event) {
        // Fixes arrive every couple of seconds. Pushing them into a WebView that
        // Android has frozen would just pile up work for whenever it thaws, and the
        // UI re-reads the state on resume anyway.
        if ("location".equals(event) && !visible) return;

        try {
            JSObject payload = stateObject();
            payload.put("event", event);
            notifyListeners(event, payload);
            notifyListeners("state", payload);
        } catch (Throwable ignored) {
            // Never let UI delivery break tracking.
        }
    }

    // ---------- Journey control ----------

    @PluginMethod
    public void start(PluginCall call) {
        Double lat = call.getDouble("lat");
        Double lng = call.getDouble("lng");
        if (lat == null || lng == null) {
            call.reject("A destination latitude and longitude are required.");
            return;
        }
        // Capacitor's location alias requires BOTH fine and coarse. Android 12+ can
        // grant only approximate (coarse), which made start() reject even though
        // GPS/network updates would work. Check the OS permissions directly.
        if (!hasLocationAccess()) {
            call.reject("Location permission has not been granted.", "NOT_AUTHORIZED");
            return;
        }
        float radiusMeters = radiusFromCall(call);
        String name = call.getString("name", "your destination");

        Trip.start(getContext(), lat, lng, name, radiusMeters);
        // Seed a cached fix before resolve() so the UI gets Distance / Last update
        // immediately instead of sitting on "—" until the service's first callback.
        seedLastKnownFix();
        ArrivalService.start(getContext());
        call.resolve(stateObject());
    }

    /** Best-effort cached location so hasFix() is true as soon as tracking starts. */
    private void seedLastKnownFix() {
        if (!hasLocationAccess()) return;
        LocationManager lm =
                (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return;
        Location best = lastKnown(lm);
        if (best == null) return;
        float accuracy = best.hasAccuracy() ? best.getAccuracy() : -1f;
        float speed = best.hasSpeed() ? best.getSpeed() : -1f;
        float[] result = new float[1];
        Location.distanceBetween(
                best.getLatitude(), best.getLongitude(),
                Trip.getLat(getContext()), Trip.getLng(getContext()),
                result
        );
        Trip.setLastFix(
                getContext(),
                best.getLatitude(),
                best.getLongitude(),
                accuracy,
                result[0],
                speed
        );
    }

    @PluginMethod
    public void stop(PluginCall call) {
        AlarmRinger.stop(getContext());
        Trip.clear(getContext());
        ArrivalService.stop(getContext());
        call.resolve(stateObject());
    }

    @PluginMethod
    public void stopAlarm(PluginCall call) {
        AlarmRinger.dismiss(getContext());
        call.resolve(stateObject());
    }

    /** Rings the real alarm so the user can lock the phone and confirm it wakes them. */
    @PluginMethod
    public void testAlarm(PluginCall call) {
        AlarmRinger.start(getContext(), "your test destination", 0f);
        call.resolve(stateObject());
    }

    @PluginMethod
    public void updateRadius(PluginCall call) {
        Trip.setRadius(getContext(), radiusFromCall(call));
        call.resolve(stateObject());
    }

    @PluginMethod
    public void getState(PluginCall call) {
        call.resolve(stateObject());
    }

    private float radiusFromCall(PluginCall call) {
        Double radiusKm = call.getDouble("radiusKm");
        float metres = radiusKm == null ? 1000f : (float) (radiusKm * 1000d);
        return Math.max(50f, metres);
    }

    private JSObject stateObject() {
        Context ctx = getContext();
        JSObject state = new JSObject();
        boolean active = Trip.isActive(ctx);
        state.put("active", active);
        state.put("triggered", Trip.isTriggered(ctx));
        state.put("ringing", AlarmRinger.isRinging());
        state.put("radiusKm", Trip.getRadius(ctx) / 1000d);

        if (active) {
            JSObject destination = new JSObject();
            destination.put("lat", Trip.getLat(ctx));
            destination.put("lng", Trip.getLng(ctx));
            destination.put("name", Trip.getName(ctx));
            state.put("destination", destination);
        }

        if (Trip.hasFix(ctx)) {
            float distanceM = Trip.getDistance(ctx);
            float speedMps = Trip.getSpeed(ctx);
            state.put("lat", Trip.getLastLat(ctx));
            state.put("lng", Trip.getLastLng(ctx));
            state.put("accuracy", Trip.getAccuracy(ctx));
            state.put("distanceKm", distanceM / 1000d);
            state.put("speedMps", speedMps);
            state.put("etaSeconds", etaSeconds(distanceM, speedMps));
            state.put("updatedAt", Trip.getUpdatedAt(ctx));
        }

        state.put("health", healthObject());
        return state;
    }

    /** ETA in seconds, or -1 when speed is too low / unknown to estimate. */
    private static double etaSeconds(float distanceM, float speedMps) {
        if (distanceM < 0) return -1d;
        if (distanceM <= 0) return 0d;
        // Ignore crawling / stationary readings — they make ETA explode.
        if (speedMps < 0.8f) return -1d;
        return distanceM / speedMps;
    }

    // ---------- Readiness checks ----------

    private boolean hasLocationAccess() {
        Context ctx = getContext();
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private JSObject healthObject() {
        JSObject health = new JSObject();
        health.put("location", hasLocationAccess());
        health.put("backgroundLocation", hasBackgroundLocation());
        health.put("notifications", notificationsEnabled());
        health.put("locationServices", locationServicesEnabled());
        health.put("batteryUnrestricted", ignoringBatteryOptimizations());
        health.put("fullScreenAlarm", canUseFullScreenIntent());
        health.put("needsBackgroundRequest", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q);
        return health;
    }

    private boolean hasBackgroundLocation() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true;
        return ContextCompat.checkSelfPermission(
                getContext(), Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean notificationsEnabled() {
        try {
            return NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        } catch (Throwable t) {
            return true;
        }
    }

    private boolean locationServicesEnabled() {
        LocationManager lm = (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) return lm.isLocationEnabled();
            return lm.isProviderEnabled(LocationManager.GPS_PROVIDER)
                    || lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Throwable t) {
            return false;
        }
    }

    private boolean ignoringBatteryOptimizations() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        if (pm == null) return true;
        try {
            return pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
        } catch (Throwable t) {
            return true;
        }
    }

    private boolean canUseFullScreenIntent() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return true;
        try {
            android.app.NotificationManager nm =
                    (android.app.NotificationManager) getContext().getSystemService(Context.NOTIFICATION_SERVICE);
            return nm == null || nm.canUseFullScreenIntent();
        } catch (Throwable t) {
            return true;
        }
    }

    // ---------- Permissions ----------

    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        if (hasLocationAccess()) {
            call.resolve(stateObject());
            return;
        }
        requestPermissionForAlias("location", call, "afterPermissionRequest");
    }

    @PluginMethod
    public void requestBackgroundLocationPermission(PluginCall call) {
        // Android 10+ insists that background location is asked for on its own,
        // after foreground location has already been granted.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || hasBackgroundLocation()) {
            call.resolve(stateObject());
            return;
        }
        if (!hasLocationAccess()) {
            call.reject("Grant location access first.", "NEEDS_FOREGROUND_LOCATION");
            return;
        }
        requestPermissionForAlias("backgroundLocation", call, "afterPermissionRequest");
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || notificationsEnabled()) {
            call.resolve(stateObject());
            return;
        }
        requestPermissionForAlias("notifications", call, "afterPermissionRequest");
    }

    @PermissionCallback
    private void afterPermissionRequest(PluginCall call) {
        call.resolve(stateObject());
    }

    // ---------- Settings shortcuts ----------

    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || ignoringBatteryOptimizations()) {
            call.resolve(stateObject());
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                    .setData(Uri.parse("package:" + getContext().getPackageName()))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Throwable t) {
            openSettingsScreen(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS, false);
        }
        call.resolve(stateObject());
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        openSettingsScreen(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, true);
        call.resolve();
    }

    @PluginMethod
    public void openLocationSettings(PluginCall call) {
        openSettingsScreen(Settings.ACTION_LOCATION_SOURCE_SETTINGS, false);
        call.resolve();
    }

    @PluginMethod
    public void openFullScreenIntentSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            openSettingsScreen(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, true);
        } else {
            openSettingsScreen(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, true);
        }
        call.resolve();
    }

    private void openSettingsScreen(String action, boolean withPackage) {
        try {
            Intent intent = new Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (withPackage) {
                intent.setData(Uri.fromParts("package", getContext().getPackageName(), null));
            }
            getContext().startActivity(intent);
        } catch (Throwable ignored) {
        }
    }

    // ---------- One-shot fix for the "starting point" display ----------

    @PluginMethod
    public void getCurrentPosition(final PluginCall call) {
        if (!hasLocationAccess()) {
            call.reject("Location permission has not been granted.", "NOT_AUTHORIZED");
            return;
        }
        final LocationManager lm =
                (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) {
            call.reject("Location services are unavailable on this device.");
            return;
        }

        final Handler handler = new Handler(Looper.getMainLooper());
        final boolean[] done = {false};
        final LocationListener listener = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                finishPosition(call, lm, this, done, location, null);
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {}

            @Override
            public void onProviderEnabled(String provider) {}

            @Override
            public void onProviderDisabled(String provider) {}
        };

        try {
            for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
                if (lm.isProviderEnabled(provider)) {
                    lm.requestLocationUpdates(provider, 0L, 0f, listener, Looper.getMainLooper());
                }
            }
        } catch (SecurityException e) {
            call.reject("Location permission has not been granted.", "NOT_AUTHORIZED");
            return;
        } catch (Throwable ignored) {
        }

        handler.postDelayed(() -> {
            Location fallback = lastKnown(lm);
            if (fallback != null) {
                finishPosition(call, lm, listener, done, fallback, null);
            } else {
                finishPosition(call, lm, listener, done, null,
                        "Could not get a location fix. Make sure GPS is on and you have a view of the sky.");
            }
        }, ONE_SHOT_TIMEOUT_MS);

        // A recent cached fix is good enough to draw the map straight away.
        Location cached = lastKnown(lm);
        if (cached != null && System.currentTimeMillis() - cached.getTime() < 120_000L) {
            finishPosition(call, lm, listener, done, cached, null);
        }
    }

    private void finishPosition(
            PluginCall call,
            LocationManager lm,
            LocationListener listener,
            boolean[] done,
            Location location,
            String error
    ) {
        if (done[0]) return;
        done[0] = true;
        try {
            lm.removeUpdates(listener);
        } catch (Throwable ignored) {
        }
        if (location != null) {
            call.resolve(locationObject(location));
        } else {
            call.reject(error == null ? "Location unavailable." : error, "TIMEOUT");
        }
    }

    private Location lastKnown(LocationManager lm) {
        Location best = null;
        String[] providers = {LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER};
        for (String provider : providers) {
            try {
                Location candidate = lm.getLastKnownLocation(provider);
                if (candidate == null) continue;
                if (best == null || candidate.getTime() > best.getTime()) best = candidate;
            } catch (SecurityException | IllegalArgumentException ignored) {
            }
        }
        return best;
    }

    private JSObject locationObject(Location location) {
        JSObject result = new JSObject();
        result.put("lat", location.getLatitude());
        result.put("lng", location.getLongitude());
        result.put("accuracy", location.hasAccuracy() ? location.getAccuracy() : -1f);
        result.put("time", location.getTime());
        return result;
    }
}
