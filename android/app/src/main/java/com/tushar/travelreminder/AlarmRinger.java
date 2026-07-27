package com.tushar.travelreminder;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Log;

import androidx.core.app.NotificationCompat;

/**
 * The arrival alarm, played entirely from native code.
 *
 * Sound goes out on the alarm audio stream through a looping MediaPlayer, which
 * keeps playing with the screen off and ignores the ringer being on silent. The
 * notification carries a full-screen intent so {@link AlarmActivity} appears over
 * the lock screen, and a wake lock turns the display on.
 */
public final class AlarmRinger {

    private static final String TAG = ArrivalService.TAG;
    private static final String CHANNEL_ALARM = "travel_arrival_alarm";
    private static final int NOTIF_ALARM = 7411;
    /** Stop by itself eventually so a missed alarm cannot flatten the battery. */
    private static final long MAX_RING_MS = 10 * 60 * 1000L;

    private static MediaPlayer player;
    private static Vibrator vibrator;
    private static PowerManager.WakeLock screenLock;
    private static boolean ringing = false;
    private static final Handler handler = new Handler(Looper.getMainLooper());

    private AlarmRinger() {}

    public static boolean isRinging() {
        return ringing;
    }

    public static synchronized void start(Context context, String destination, float distance) {
        Context ctx = context.getApplicationContext();
        createChannel(ctx);
        showNotification(ctx, destination, distance);
        if (ringing) return;
        ringing = true;

        wakeScreen(ctx);
        playSound(ctx);
        startVibrating(ctx);

        handler.removeCallbacks(autoStop);
        handler.postDelayed(autoStop, MAX_RING_MS);
    }

    /**
     * Silences the alarm and, if this was a real arrival rather than a test,
     * finishes the journey.
     */
    public static void dismiss(Context context) {
        boolean arrived = Trip.isTriggered(context);
        stop(context);
        if (arrived) {
            Trip.clear(context);
            ArrivalService.stop(context);
        }
        UpdateBus.publish("stopped");
    }

    public static synchronized void stop(Context context) {
        Context ctx = context.getApplicationContext();
        ringing = false;
        handler.removeCallbacks(autoStop);

        if (player != null) {
            try {
                player.stop();
            } catch (Throwable ignored) {
            }
            try {
                player.release();
            } catch (Throwable ignored) {
            }
            player = null;
        }
        if (vibrator != null) {
            try {
                vibrator.cancel();
            } catch (Throwable ignored) {
            }
            vibrator = null;
        }
        if (screenLock != null) {
            try {
                if (screenLock.isHeld()) screenLock.release();
            } catch (Throwable ignored) {
            }
            screenLock = null;
        }
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(NOTIF_ALARM);
    }

    private static final Runnable autoStop = new Runnable() {
        @Override
        public void run() {
            // Left to run its course: silence the noise but keep the notification
            // around so the user still sees they arrived.
            if (player != null) {
                try {
                    player.stop();
                    player.release();
                } catch (Throwable ignored) {
                }
                player = null;
            }
            if (vibrator != null) {
                try {
                    vibrator.cancel();
                } catch (Throwable ignored) {
                }
                vibrator = null;
            }
            ringing = false;
        }
    };

    // ---------- Sound ----------

    private static void playSound(Context ctx) {
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                try {
                    int max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM);
                    if (am.getStreamVolume(AudioManager.STREAM_ALARM) < max) {
                        am.setStreamVolume(AudioManager.STREAM_ALARM, max, 0);
                    }
                } catch (Throwable ignored) {
                    // Blocked by Do Not Disturb policy; the alarm still plays.
                }
            }

            Uri tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (tone == null) tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (tone == null) tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            if (tone == null) return;

            MediaPlayer mp = new MediaPlayer();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                mp.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build());
            } else {
                mp.setAudioStreamType(AudioManager.STREAM_ALARM);
            }
            mp.setDataSource(ctx, tone);
            mp.setLooping(true);
            mp.prepare();
            mp.start();
            player = mp;
        } catch (Throwable t) {
            Log.e(TAG, "Could not play the alarm tone", t);
        }
    }

    private static void startVibrating(Context ctx) {
        try {
            Vibrator v = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (v == null || !v.hasVibrator()) return;
            long[] pattern = {0, 900, 500};
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                v.vibrate(VibrationEffect.createWaveform(pattern, 0),
                        new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_ALARM)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                                .build());
            } else {
                v.vibrate(pattern, 0);
            }
            vibrator = v;
        } catch (Throwable t) {
            Log.w(TAG, "Could not vibrate", t);
        }
    }

    private static void wakeScreen(Context ctx) {
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            @SuppressWarnings("deprecation")
            PowerManager.WakeLock lock = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                            | PowerManager.ACQUIRE_CAUSES_WAKEUP
                            | PowerManager.ON_AFTER_RELEASE,
                    "TravelReminder:alarm");
            lock.setReferenceCounted(false);
            lock.acquire(60_000L);
            screenLock = lock;
        } catch (Throwable t) {
            Log.w(TAG, "Could not wake the screen", t);
        }
    }

    // ---------- Notification ----------

    private static void createChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ALARM, "Arrival alarm", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Rings when you reach your stop");
        // The looping MediaPlayer is the alarm; the channel stays quiet so the two
        // do not fight each other.
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        channel.setBypassDnd(true);
        nm.createNotificationChannel(channel);
    }

    private static void showNotification(Context ctx, String destination, float distance) {
        Intent full = new Intent(ctx, AlarmActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK)
                .putExtra(AlarmActivity.EXTRA_DESTINATION, destination)
                .putExtra(AlarmActivity.EXTRA_DISTANCE, distance);
        PendingIntent fullScreen = PendingIntent.getActivity(
                ctx, 2, full, ArrivalService.pendingIntentFlags(0));

        Intent stop = new Intent(ctx, ControlReceiver.class).setAction(ControlReceiver.ACTION_STOP_ALARM);
        PendingIntent stopIntent = PendingIntent.getBroadcast(
                ctx, 3, stop, ArrivalService.pendingIntentFlags(0));

        String body = "You are within " + ArrivalService.formatDistance(distance)
                + " of " + destination + ". Time to get ready!";

        Notification notification = new NotificationCompat.Builder(ctx, CHANNEL_ALARM)
                .setContentTitle("Almost at your stop!")
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(false)
                .setFullScreenIntent(fullScreen, true)
                .setContentIntent(fullScreen)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop alarm", stopIntent)
                .build();

        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ALARM, notification);

        // On Android 10+ a background app normally cannot launch an activity, but a
        // full-screen intent can. If the system declined it, try directly anyway —
        // the sound is already playing either way.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                && nm != null && !nm.canUseFullScreenIntent()) {
            try {
                ctx.startActivity(full);
            } catch (Throwable ignored) {
            }
        }
    }
}
