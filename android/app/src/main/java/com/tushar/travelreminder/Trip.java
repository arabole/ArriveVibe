package com.tushar.travelreminder;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * The trip the user is currently on, stored in SharedPreferences.
 *
 * The tracking service, the alarm and the WebView UI all read and write the trip
 * through this class. Keeping it on disk rather than in the WebView means the
 * journey survives the WebView being frozen while the phone is locked, the app
 * being swiped away, or the process being killed and restarted by Android.
 */
public final class Trip {
    private static final String PREFS = "travel_reminder_trip";

    private Trip() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static void start(Context ctx, double lat, double lng, String name, float radiusMeters) {
        prefs(ctx).edit()
                .putBoolean("active", true)
                .putBoolean("triggered", false)
                .putLong("lat", Double.doubleToRawLongBits(lat))
                .putLong("lng", Double.doubleToRawLongBits(lng))
                .putString("name", name == null ? "your destination" : name)
                .putFloat("radius", radiusMeters)
                .putLong("startedAt", System.currentTimeMillis())
                .remove("lastLat")
                .remove("lastLng")
                .remove("accuracy")
                .remove("distance")
                .remove("speed")
                .remove("updatedAt")
                .apply();
    }

    public static void clear(Context ctx) {
        prefs(ctx).edit().clear().apply();
    }

    public static boolean isActive(Context ctx) {
        return prefs(ctx).getBoolean("active", false);
    }

    public static boolean isTriggered(Context ctx) {
        return prefs(ctx).getBoolean("triggered", false);
    }

    public static void setTriggered(Context ctx, boolean triggered) {
        prefs(ctx).edit().putBoolean("triggered", triggered).apply();
    }

    public static double getLat(Context ctx) {
        return Double.longBitsToDouble(prefs(ctx).getLong("lat", 0L));
    }

    public static double getLng(Context ctx) {
        return Double.longBitsToDouble(prefs(ctx).getLong("lng", 0L));
    }

    public static String getName(Context ctx) {
        return prefs(ctx).getString("name", "your destination");
    }

    /** Alert radius in metres. */
    public static float getRadius(Context ctx) {
        return prefs(ctx).getFloat("radius", 1000f);
    }

    public static void setRadius(Context ctx, float radiusMeters) {
        prefs(ctx).edit().putFloat("radius", radiusMeters).apply();
    }

    public static void setLastFix(Context ctx, double lat, double lng, float accuracy, float distance, float speedMps) {
        prefs(ctx).edit()
                .putLong("lastLat", Double.doubleToRawLongBits(lat))
                .putLong("lastLng", Double.doubleToRawLongBits(lng))
                .putFloat("accuracy", accuracy)
                .putFloat("distance", distance)
                .putFloat("speed", speedMps)
                .putLong("updatedAt", System.currentTimeMillis())
                .apply();
    }

    public static boolean hasFix(Context ctx) {
        return prefs(ctx).contains("updatedAt");
    }

    public static double getLastLat(Context ctx) {
        return Double.longBitsToDouble(prefs(ctx).getLong("lastLat", 0L));
    }

    public static double getLastLng(Context ctx) {
        return Double.longBitsToDouble(prefs(ctx).getLong("lastLng", 0L));
    }

    public static float getAccuracy(Context ctx) {
        return prefs(ctx).getFloat("accuracy", -1f);
    }

    /** Distance to the destination in metres, or -1 before the first fix. */
    public static float getDistance(Context ctx) {
        return prefs(ctx).getFloat("distance", -1f);
    }

    /** Ground speed in metres/second, or -1 if unknown. */
    public static float getSpeed(Context ctx) {
        return prefs(ctx).getFloat("speed", -1f);
    }

    public static long getUpdatedAt(Context ctx) {
        return prefs(ctx).getLong("updatedAt", 0L);
    }
}
