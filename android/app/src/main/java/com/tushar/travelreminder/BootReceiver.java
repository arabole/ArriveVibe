package com.tushar.travelreminder;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Resumes an unfinished journey after a reboot or an app update. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (Trip.isActive(context)) ArrivalService.start(context);
    }
}
