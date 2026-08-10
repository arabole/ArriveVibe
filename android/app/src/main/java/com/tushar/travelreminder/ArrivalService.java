package com.tushar.travelreminder;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * Foreground service that owns the whole journey: it pulls GPS fixes, works out
 * how far away the destination is, and fires the alarm — all in native code.
 *
 * The previous version did the distance maths in the WebView, which Android
 * freezes as soon as the screen turns off, so the alarm never fired when locked.
 * Nothing here touches the WebView.
 */
public class ArrivalService extends Service implements LocationListener {

    static final String TAG = "TravelReminder";

    public static final String ACTION_START = "com.tushar.travelreminder.action.START";
    public static final String ACTION_STOP = "com.tushar.travelreminder.action.STOP";
    public static final String ACTION_PING = "com.tushar.travelreminder.action.PING";

    private static final String CHANNEL_TRACKING = "travel_tracking";
    private static final int NOTIF_TRACKING = 7311;
    private static final int REQ_PING = 7312;

    private static final long GPS_MIN_TIME_MS = 1_000L;
    private static final long NETWORK_MIN_TIME_MS = 5_000L;
    /** How often we check that fixes are still arriving. */
    private static final long SELF_CHECK_MS = 15_000L;
    /** Re-register sooner before the first fix; then use the longer stale window. */
    private static final long STALE_BEFORE_FIRST_FIX_MS = 20_000L;
    /** If no fix arrives within this window, tear down and re-register the providers. */
    private static final long STALE_FIX_MS = 60_000L;
    /** Wake-up alarm interval, so Doze can never park us for long. */
    private static final long PING_INTERVAL_MS = 120_000L;
    /** Fixes vaguer than this are shown but never used to fire the alarm. */
    private static final float MAX_TRIGGER_ACCURACY_M = 2_000f;
    /** Android caps wake locks; a journey longer than this can re-acquire on the next ping. */
    private static final long WAKE_LOCK_MS = 6 * 60 * 60 * 1000L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private LocationManager locationManager;
    private PowerManager.WakeLock wakeLock;
    private boolean listening = false;
    private boolean receivedFix = false;
    private long lastFixElapsed = 0L;
    private int activeProviders = 0;
    private String lastNotificationText = null;

    public static void start(Context ctx) {
        send(ctx, ACTION_START);
    }

    public static void stop(Context ctx) {
        send(ctx, ACTION_STOP);
    }

    public static void ping(Context ctx) {
        send(ctx, ACTION_PING);
    }

    private static void send(Context ctx, String action) {
        Intent intent = new Intent(ctx, ArrivalService.class).setAction(action);
        try {
            ContextCompat.startForegroundService(ctx, intent);
        } catch (Throwable t) {
            Log.w(TAG, "Could not start tracking service", t);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Android gives us ~5 seconds to show a notification no matter why we were
        // started, so this has to happen before anything else can fail.
        goForeground(buildTrackingNotification(describeProgress()));

        String action = intent == null ? ACTION_PING : intent.getAction();

        if (ACTION_STOP.equals(action) || !Trip.isActive(this)) {
            shutdown();
            return START_NOT_STICKY;
        }

        acquireWakeLock();
        schedulePing();

        if (Trip.isTriggered(this)) {
            // Arrived already: hold the service (and the process) up so the alarm
            // keeps ringing until the user stops it.
            AlarmRinger.start(this, Trip.getName(this), Trip.getDistance(this));
        } else {
            receivedFix = Trip.hasFix(this);
            startListening();
            handler.removeCallbacks(selfCheck);
            handler.postDelayed(selfCheck, SELF_CHECK_MS);
        }

        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopListening();
        handler.removeCallbacksAndMessages(null);
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // The user swiped the app out of recents. The journey is still on, so ask
        // Android to bring us straight back.
        if (Trip.isActive(this)) {
            scheduleWakeUp(2_000L);
        }
        super.onTaskRemoved(rootIntent);
    }

    // ---------- Location ----------

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void startListening() {
        if (locationManager == null || !hasLocationPermission()) {
            updateNotification("Location permission missing — open the app to fix it");
            return;
        }
        stopListening();

        activeProviders = 0;
        requestProvider(LocationManager.GPS_PROVIDER, GPS_MIN_TIME_MS);
        requestProvider(LocationManager.NETWORK_PROVIDER, NETWORK_MIN_TIME_MS);
        requestProvider(LocationManager.PASSIVE_PROVIDER, GPS_MIN_TIME_MS);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            requestProvider(LocationManager.FUSED_PROVIDER, GPS_MIN_TIME_MS);
        }

        listening = activeProviders > 0;
        // Do not pretend we already have a fresh fix — that delayed the self-check
        // restart and left the UI stuck on "—" when providers failed to register.
        if (!receivedFix) lastFixElapsed = 0L;

        if (activeProviders == 0) {
            updateNotification("Waiting for GPS — turn on Location / High accuracy");
            Log.w(TAG, "No location providers accepted the request");
        }

        Location seed = bestLastKnownLocation();
        if (seed != null) {
            // Seeded fixes can be minutes old, so they update the display but are
            // never allowed to fire the alarm.
            handleLocation(seed, false);
        } else {
            updateNotification("Getting your location…");
        }
    }

    private void requestProvider(String provider, long minTimeMs) {
        try {
            if (!locationManager.isProviderEnabled(provider)) return;
            locationManager.requestLocationUpdates(provider, minTimeMs, 0f, this, Looper.getMainLooper());
            activeProviders++;
        } catch (SecurityException e) {
            Log.w(TAG, "No permission for provider " + provider, e);
        } catch (Throwable t) {
            Log.w(TAG, "Provider unavailable: " + provider, t);
        }
    }

    private void stopListening() {
        if (locationManager != null) {
            try {
                locationManager.removeUpdates(this);
            } catch (Throwable ignored) {
            }
        }
        listening = false;
        activeProviders = 0;
    }

    private Location bestLastKnownLocation() {
        if (locationManager == null || !hasLocationPermission()) return null;
        String[] providers = {LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER};
        Location best = null;
        for (String provider : providers) {
            try {
                Location candidate = locationManager.getLastKnownLocation(provider);
                if (candidate == null) continue;
                if (best == null || candidate.getTime() > best.getTime()) best = candidate;
            } catch (SecurityException | IllegalArgumentException ignored) {
            }
        }
        return best;
    }

    @Override
    public void onLocationChanged(Location location) {
        handleLocation(location, true);
    }

    // Required on API levels below 30, where these are not default methods.
    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(String provider) {
        if (Trip.isActive(this) && !Trip.isTriggered(this)) startListening();
    }

    @Override
    public void onProviderDisabled(String provider) {}

    private void handleLocation(Location location, boolean allowTrigger) {
        if (location == null || !Trip.isActive(this)) return;

        lastFixElapsed = SystemClock.elapsedRealtime();
        receivedFix = true;

        float accuracy = location.hasAccuracy() ? location.getAccuracy() : -1f;
        float speed = location.hasSpeed() ? location.getSpeed() : -1f;
        float[] result = new float[1];
        Location.distanceBetween(
                location.getLatitude(), location.getLongitude(),
                Trip.getLat(this), Trip.getLng(this),
                result
        );
        float distance = result[0];

        Trip.setLastFix(this, location.getLatitude(), location.getLongitude(), accuracy, distance, speed);
        UpdateBus.publish("location");

        boolean accurateEnough = accuracy < 0 || accuracy <= MAX_TRIGGER_ACCURACY_M;
        if (allowTrigger && accurateEnough && !Trip.isTriggered(this) && distance <= Trip.getRadius(this)) {
            triggerArrival(distance);
            return;
        }

        updateNotification(describeProgress());
    }

    private void triggerArrival(float distance) {
        Trip.setTriggered(this, true);
        stopListening();
        handler.removeCallbacks(selfCheck);
        updateNotification("You have arrived — alarm ringing");
        AlarmRinger.start(this, Trip.getName(this), distance);
        UpdateBus.publish("arrival");
    }

    /** Re-registers the providers if fixes have dried up, which some OEM ROMs do silently. */
    private final Runnable selfCheck = new Runnable() {
        @Override
        public void run() {
            if (!Trip.isActive(ArrivalService.this) || Trip.isTriggered(ArrivalService.this)) return;
            long staleWindow = receivedFix ? STALE_FIX_MS : STALE_BEFORE_FIRST_FIX_MS;
            long age = lastFixElapsed == 0L
                    ? Long.MAX_VALUE
                    : SystemClock.elapsedRealtime() - lastFixElapsed;
            if (!listening || activeProviders == 0 || age > staleWindow) {
                Log.w(TAG, "No location fixes recently — restarting location updates");
                startListening();
            }
            acquireWakeLock();
            handler.postDelayed(this, SELF_CHECK_MS);
        }
    };

    // ---------- Keeping the CPU and the service alive ----------

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            if (wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TravelReminder:tracking");
                wakeLock.setReferenceCounted(false);
            }
            if (!wakeLock.isHeld()) wakeLock.acquire(WAKE_LOCK_MS);
        } catch (Throwable t) {
            Log.w(TAG, "Could not acquire wake lock", t);
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {
        }
        wakeLock = null;
    }

    private void schedulePing() {
        scheduleWakeUp(PING_INTERVAL_MS);
    }

    /**
     * An exact wake-up alarm that re-enters the service. It pulls the device out of
     * Doze on a fixed cadence and revives us if an aggressive ROM killed the service.
     */
    private void scheduleWakeUp(long delayMs) {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        PendingIntent pi = pingIntent(this);
        long at = SystemClock.elapsedRealtime() + delayMs;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi);
            } else {
                am.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi);
            }
        } catch (SecurityException e) {
            // Exact alarms not permitted on this device — inexact still beats nothing.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi);
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi);
            }
        }
    }

    private void cancelWakeUp() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(pingIntent(this));
    }

    static PendingIntent pingIntent(Context ctx) {
        Intent intent = new Intent(ctx, ControlReceiver.class).setAction(ACTION_PING);
        return PendingIntent.getBroadcast(ctx, REQ_PING, intent, pendingIntentFlags(0));
    }

    static int pendingIntentFlags(int extra) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            return extra | PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        }
        return extra | PendingIntent.FLAG_UPDATE_CURRENT;
    }

    private void shutdown() {
        AlarmRinger.stop(this);
        stopListening();
        cancelWakeUp();
        handler.removeCallbacksAndMessages(null);
        releaseWakeLock();
        UpdateBus.publish("stopped");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(Service.STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    // ---------- Notification ----------

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_TRACKING, "Journey tracking", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shows how far you are from your stop while tracking");
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        nm.createNotificationChannel(channel);
    }

    private String describeProgress() {
        if (!Trip.isActive(this)) return "Not tracking";
        if (Trip.isTriggered(this)) return "You have arrived — alarm ringing";
        float distance = Trip.getDistance(this);
        String target = "alert at " + formatDistance(Trip.getRadius(this));
        if (distance < 0) return "Getting your location… · " + target;
        return formatDistance(distance) + " to " + Trip.getName(this) + " · " + target;
    }

    static String formatDistance(float metres) {
        if (metres < 0) return "—";
        if (metres < 1000f) return Math.round(metres) + " m";
        return String.format(java.util.Locale.US, "%.2f km", metres / 1000f);
    }

    private Notification buildTrackingNotification(String text) {
        Intent open = new Intent(this, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openIntent = PendingIntent.getActivity(this, 0, open, pendingIntentFlags(0));

        Intent stop = new Intent(this, ControlReceiver.class).setAction(ControlReceiver.ACTION_STOP_TRIP);
        PendingIntent stopIntent = PendingIntent.getBroadcast(this, 1, stop, pendingIntentFlags(0));

        return new NotificationCompat.Builder(this, CHANNEL_TRACKING)
                .setContentTitle("Travel Reminder is active")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setContentIntent(openIntent)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent)
                .build();
    }

    private void goForeground(Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_TRACKING, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            } else {
                startForeground(NOTIF_TRACKING, notification);
            }
        } catch (Throwable t) {
            Log.e(TAG, "Failed to enter the foreground", t);
            try {
                startForeground(NOTIF_TRACKING, notification);
            } catch (Throwable ignored) {
            }
        }
    }

    private void updateNotification(String text) {
        if (text == null || text.equals(lastNotificationText)) return;
        lastNotificationText = text;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        try {
            nm.notify(NOTIF_TRACKING, buildTrackingNotification(text));
        } catch (Throwable ignored) {
        }
    }
}
