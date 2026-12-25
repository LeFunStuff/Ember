package com.azure.ember;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.View;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Ember native shell: a single Activity hosting the Ember web app from
 * assets/. All chat logic (Supabase REST + Realtime, demo mode) lives in
 * assets/app.js; this class only provides the device bridge:
 * file picking, saving downloads, notifications, share/open, and
 * SharedPreferences storage for the backend config (never hardcoded).
 */
public class MainActivity extends Activity {
    private static final int REQ_PICK_FILE = 4101;
    private static final int REQ_FILE_CHOOSER = 4102;
    private static final int REQ_NOTIF_PERM = 4103;
    private static final long MAX_PICK_BYTES = 25L * 1024 * 1024;
    private static final String CHANNEL_ID = "ember_messages";

    private WebView web;
    private ValueCallback<Uri[]> fileChooserCallback;
    private final AtomicInteger notifSeq = new AtomicInteger(1000);
    /** room_id -> notification id, so seen messages can clear theirs. */
    private final Map<String, Integer> notifByRoom = new ConcurrentHashMap<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor("#140B08"));
        w.setNavigationBarColor(Color.parseColor("#140B08"));
        w.getDecorView().setSystemUiVisibility(0);

        createNotificationChannel();
        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIF_PERM);
        }

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#140B08"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        // The app is local assets talking to a user-configured https backend.
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        web.addJavascriptInterface(new Bridge(), "EmberNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri url = req.getUrl();
                String scheme = url.getScheme();
                if ("file".equals(scheme)) return false;
                // External links open in the system browser, never in-app.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (Exception ignored) { }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                try {
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                } catch (Exception e) {
                    fileChooserCallback = null;
                    return false;
                }
                return true;
            }
        });
        setContentView(web);
        web.loadUrl("file:///android_asset/index.html");
        handleAuthIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAuthIntent(intent);
    }

    /** Invite/recovery deep link ember://auth#access_token=... -> web app.
        Delayed slightly so app.js has booted and defined the handler. */
    private void handleAuthIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data == null || !"ember".equals(data.getScheme())) return;
        final String url = data.toString();
        web.postDelayed(() -> callJs(
            "window.__emberAuthLink && window.__emberAuthLink("
                    + JSONObject.quote(url) + ")"), 900);
    }

    @Override
    public void onBackPressed() {
        // Let the web app consume back (close chat / sheet) first.
        web.evaluateJavascript(
            "(window.__emberBack && window.__emberBack()) ? 'handled' : 'exit'",
            value -> {
                if (value == null || !value.contains("handled")) finish();
            });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
            if (fileChooserCallback != null) {
                fileChooserCallback.onReceiveValue(result);
                fileChooserCallback = null;
            }
            return;
        }
        if (requestCode == REQ_PICK_FILE) {
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                callJs("window.__emberFilePicked && window.__emberFilePicked(null)");
                return;
            }
            final Uri uri = data.getData();
            new Thread(() -> {
                try {
                    String name = queryDisplayName(uri);
                    String mime = getContentResolver().getType(uri);
                    if (mime == null) mime = "application/octet-stream";
                    byte[] bytes = readAll(uri, MAX_PICK_BYTES);
                    JSONObject obj = new JSONObject();
                    obj.put("name", name);
                    obj.put("mime", mime);
                    obj.put("size", bytes.length);
                    obj.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                    callJs("window.__emberFilePicked && window.__emberFilePicked("
                            + JSONObject.quote(obj.toString()) + ")");
                } catch (Exception e) {
                    callJs("window.__emberFilePicked && window.__emberFilePicked(null,"
                            + JSONObject.quote(String.valueOf(e.getMessage())) + ")");
                }
            }).start();
        }
    }

    private String queryDisplayName(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String n = c.getString(idx);
                    if (n != null && !n.isEmpty()) return n;
                }
            }
        } catch (Exception ignored) { }
        String seg = uri.getLastPathSegment();
        return seg != null ? seg : "file";
    }

    private byte[] readAll(Uri uri, long maxBytes) throws Exception {
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) throw new Exception("Could not open file");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            long total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > maxBytes) throw new Exception("File is larger than 25 MB");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private void callJs(final String script) {
        runOnUiThread(() -> web.evaluateJavascript(script, null));
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "Ember messages", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("New messages in Ember");
        nm.createNotificationChannel(ch);
    }

    /** Device bridge exposed to assets/app.js as window.EmberNative. */
    public class Bridge {
        private SharedPreferences prefs() {
            return getSharedPreferences("ember_config", Context.MODE_PRIVATE);
        }

        /** Backend config JSON (Supabase URL + publishable key + demo flag). */
        @JavascriptInterface
        public String getConfig() {
            return prefs().getString("config_json", "");
        }

        @JavascriptInterface
        public void setConfig(String json) {
            prefs().edit().putString("config_json", json == null ? "" : json).apply();
        }

        @JavascriptInterface
        public void clearConfig() {
            prefs().edit().remove("config_json").apply();
        }

        /** Opens the system picker; result arrives via window.__emberFilePicked. */
        @JavascriptInterface
        public void pickFile() {
            runOnUiThread(() -> {
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                try {
                    startActivityForResult(intent, REQ_PICK_FILE);
                } catch (Exception e) {
                    callJs("window.__emberFilePicked && window.__emberFilePicked(null,"
                            + JSONObject.quote("No file picker available") + ")");
                }
            });
        }

        /** Saves base64 bytes into the public Downloads collection. */
        @JavascriptInterface
        public void saveDownload(String base64, String name, String mime) {
            new Thread(() -> {
                try {
                    byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                    String safeName = (name == null || name.isEmpty()) ? "ember-file" : name;
                    if (Build.VERSION.SDK_INT >= 29) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                        values.put(MediaStore.Downloads.MIME_TYPE,
                                mime == null ? "application/octet-stream" : mime);
                        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                        Uri uri = getContentResolver().insert(
                                MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) throw new Exception("Downloads insert failed");
                        try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                            if (out == null) throw new Exception("Could not open Downloads file");
                            out.write(bytes);
                        }
                    } else {
                        java.io.File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        if (dir == null) throw new Exception("No downloads directory");
                        if (!dir.exists()) dir.mkdirs();
                        java.io.File f = new java.io.File(dir, safeName);
                        try (OutputStream out = new java.io.FileOutputStream(f)) {
                            out.write(bytes);
                        }
                    }
                    toast("Saved to Downloads: " + safeName);
                    callJs("window.__emberDownloadSaved && window.__emberDownloadSaved("
                            + JSONObject.quote(safeName) + ")");
                } catch (Exception e) {
                    toast("Save failed: " + e.getMessage());
                }
            }).start();
        }

        @JavascriptInterface
        public void notify(String title, String body) {
            notify(title, body, "");
        }

        /** One live notification per room (replaced, not stacked), so it
            can be cancelled the moment the message is seen in-app. */
        @JavascriptInterface
        public void notify(String title, String body, String roomId) {
            try {
                Intent open = new Intent(MainActivity.this, MainActivity.class);
                open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT
                        | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
                PendingIntent pi = PendingIntent.getActivity(
                        MainActivity.this, 0, open, flags);
                Notification.Builder b = Build.VERSION.SDK_INT >= 26
                        ? new Notification.Builder(MainActivity.this, CHANNEL_ID)
                        : new Notification.Builder(MainActivity.this);
                b.setSmallIcon(android.R.drawable.sym_action_chat)
                        .setContentTitle(title == null ? "Ember" : title)
                        .setContentText(body == null ? "" : body)
                        .setStyle(new Notification.BigTextStyle()
                                .bigText(body == null ? "" : body))
                        .setContentIntent(pi)
                        .setAutoCancel(true);
                NotificationManager nm = (NotificationManager)
                        getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) {
                    int id;
                    if (roomId != null && !roomId.isEmpty()) {
                        Integer existing = notifByRoom.get(roomId);
                        id = existing != null ? existing : notifSeq.incrementAndGet();
                        notifByRoom.put(roomId, id);
                    } else {
                        id = notifSeq.incrementAndGet();
                    }
                    nm.notify(id, b.build());
                }
            } catch (Exception ignored) { }
        }

        /** Cancel the notification(s) for a room once seen; empty = all. */
        @JavascriptInterface
        public void clearNotifications(String roomId) {
            try {
                NotificationManager nm = (NotificationManager)
                        getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm == null) return;
                if (roomId != null && !roomId.isEmpty()) {
                    Integer id = notifByRoom.remove(roomId);
                    if (id != null) nm.cancel(id);
                } else {
                    nm.cancelAll();
                    notifByRoom.clear();
                }
            } catch (Exception ignored) { }
        }

        @JavascriptInterface
        public void shareText(String text) {
            runOnUiThread(() -> {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/plain");
                send.putExtra(Intent.EXTRA_TEXT, text == null ? "" : text);
                try {
                    startActivity(Intent.createChooser(send, "Share via"));
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public void openUrl(String url) {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public void toast(String message) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this,
                    message == null ? "" : message, Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public void vibrate(int ms) {
            try {
                Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (v == null) return;
                if (Build.VERSION.SDK_INT >= 26) {
                    v.vibrate(VibrationEffect.createOneShot(
                            Math.max(1, Math.min(ms, 200)), VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    v.vibrate(Math.max(1, Math.min(ms, 200)));
                }
            } catch (Exception ignored) { }
        }

        @JavascriptInterface
        public boolean isNative() {
            return true;
        }
    }
}
