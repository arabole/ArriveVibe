package com.tushar.travelreminder;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Lets the tracking service tell the Capacitor plugin about new fixes and
 * arrivals so the UI can update while the app is open.
 *
 * This is a convenience only: nothing on the tracking or alarm path depends on
 * anyone listening, so the journey still works when the WebView is frozen or gone.
 */
public final class UpdateBus {
    public interface Listener {
        void onTripEvent(String event);
    }

    private static final List<Listener> listeners = new CopyOnWriteArrayList<>();

    private UpdateBus() {}

    public static void register(Listener listener) {
        if (listener != null && !listeners.contains(listener)) listeners.add(listener);
    }

    public static void unregister(Listener listener) {
        listeners.remove(listener);
    }

    public static void publish(String event) {
        for (Listener listener : listeners) {
            try {
                listener.onTripEvent(event);
            } catch (Throwable ignored) {
                // A dead WebView must never break tracking.
            }
        }
    }
}
