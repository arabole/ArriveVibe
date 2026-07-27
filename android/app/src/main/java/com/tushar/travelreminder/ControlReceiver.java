package com.tushar.travelreminder;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Handles the notification buttons and the periodic wake-up that keeps tracking alive. */
public class ControlReceiver extends BroadcastReceiver {

    public static final String ACTION_STOP_TRIP = "com.tushar.travelreminder.action.STOP_TRIP";
    public static final String ACTION_STOP_ALARM = "com.tushar.travelreminder.action.STOP_ALARM";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) return;

        switch (action) {
            case ACTION_STOP_ALARM:
                AlarmRinger.dismiss(context);
                break;
            case ACTION_STOP_TRIP:
                Trip.clear(context);
                ArrivalService.stop(context);
                UpdateBus.publish("stopped");
                break;
            case ArrivalService.ACTION_PING:
                if (Trip.isActive(context)) ArrivalService.ping(context);
                break;
            default:
                break;
        }
    }
}
