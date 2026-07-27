package com.tushar.travelreminder;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.TextView;

/**
 * Full-screen arrival alarm. Shows over the lock screen and turns the display on,
 * the same way a clock app's alarm does, so the user sees it without unlocking.
 */
public class AlarmActivity extends Activity {

    public static final String EXTRA_DESTINATION = "destination";
    public static final String EXTRA_DISTANCE = "distance";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        showOverLockScreen();
        setContentView(R.layout.activity_alarm);
        render(getIntent());

        findViewById(R.id.alarmStopBtn).setOnClickListener(v -> {
            AlarmRinger.dismiss(this);
            finish();
        });

        ((Button) findViewById(R.id.alarmOpenBtn)).setOnClickListener(v -> {
            AlarmRinger.dismiss(this);
            startActivity(new Intent(this, MainActivity.class)
                    .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP));
            finish();
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        render(intent);
    }

    private void render(Intent intent) {
        String destination = intent == null ? null : intent.getStringExtra(EXTRA_DESTINATION);
        if (destination == null) destination = Trip.getName(this);
        float distance = intent == null ? -1f : intent.getFloatExtra(EXTRA_DISTANCE, -1f);

        TextView text = findViewById(R.id.alarmText);
        text.setText("You are within " + ArrivalService.formatDistance(distance)
                + " of " + destination + ". Time to get ready!");
    }

    private void showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null) km.requestDismissKeyguard(this, null);
        } else {
            getWindow().addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                            | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                            | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    @Override
    public void onBackPressed() {
        // The alarm should be dismissed deliberately, not by a stray back swipe.
        moveTaskToBack(true);
    }
}
