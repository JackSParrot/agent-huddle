package com.jacksparrot.agenthuddle

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

/**
 * Keeps a connection to the widget while the app is in the background, and turns "a session needs you" into
 * notifications: Allow / Deny right from the notification for permission requests, a tap for the rest.
 */
class HuddleService : Service() {

    @Volatile private var running = false
    private var worker: Thread? = null
    private var conn: HttpURLConnection? = null
    private var wifiLock: WifiManager.WifiLock? = null

    /** Notifications we've shown, by key (pending id or "done:" + session id) → notification id. */
    private val shown = mutableMapOf<String, Int>()
    private val waiting = mutableSetOf<String>()
    private var firstState = true

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        channels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        startForegroundCompat(status("Connecting…"))
        if (!running) {
            running = true
            acquireWifi()
            worker = Thread(::loop, "huddle-events").also { it.start() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        conn?.disconnect()
        worker?.interrupt()
        wifiLock?.takeIf { it.isHeld }?.release()
        val nm = NotificationManagerCompat.from(this)
        shown.values.forEach { nm.cancel(it) }
        super.onDestroy()
    }

    private fun startForegroundCompat(n: Notification) {
        if (Build.VERSION.SDK_INT >= 34) startForeground(ONGOING_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(ONGOING_ID, n)
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireWifi() {
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        @Suppress("DEPRECATION")
        wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "agenthuddle:events").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    private fun loop() {
        var backoff = 2000L
        while (running) {
            val saved = Pairing.load(this) ?: break
            val (pairing, reach) = saved.resolve()
            if (pairing == null) {
                if (reach == Pairing.Reach.UNPAIRED) {
                    updateStatus("This phone is no longer paired. Open the app and scan the QR again.")
                    break
                }
                updateStatus("Can't reach your computer. Retrying…")
                sleep(backoff)
                backoff = (backoff * 2).coerceAtMost(30_000)
                continue
            }
            if (pairing.active != saved.active) pairing.save(this)
            try {
                stream(pairing) { backoff = 2000L }
            } catch (_: Exception) {
            }
            if (running) {
                updateStatus("Reconnecting…")
                sleep(backoff)
            }
        }
        if (running) stopSelf()
    }

    private fun stream(p: Pairing, onOpen: () -> Unit) {
        val c = URL(p.api("events")).openConnection() as HttpURLConnection
        conn = c
        c.connectTimeout = 4000
        // The widget sends a heartbeat every 20 s; a longer silence means the link is gone.
        c.readTimeout = 45_000
        c.setRequestProperty("accept", "text/event-stream")
        if (c.responseCode == 401) {
            updateStatus("This phone is no longer paired. Open the app and scan the QR again.")
            running = false
            return
        }
        if (c.responseCode != 200) return
        onOpen()
        firstState = true
        BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { r ->
            val data = StringBuilder()
            while (running) {
                val line = r.readLine() ?: break
                when {
                    line.startsWith("data:") -> data.append(line.removePrefix("data:").trimStart())
                    line.isEmpty() && data.isNotEmpty() -> {
                        runCatching { onState(p, JSONObject(data.toString())) }
                        data.clear()
                    }
                }
            }
        }
    }

    private fun onState(p: Pairing, state: JSONObject) {
        val sessions = state.optJSONArray("sessions") ?: return
        val live = mutableSetOf<String>()
        val nowWaiting = mutableSetOf<String>()
        var needs = 0
        for (i in 0 until sessions.length()) {
            val s = sessions.getJSONObject(i)
            val sid = s.optString("id")
            val name = s.optString("customTitle").takeIf { it.isNotEmpty() && it != "null" } ?: folderOf(s)
            val pending = s.optJSONObject("pending")
            if (pending != null) {
                needs++
                val key = pending.optString("id")
                live += key
                if (key !in shown) notifyPending(p, key, sid, name, pending)
            } else if (s.optString("status") == "waiting") {
                nowWaiting += sid
                // Only for sessions that just finished, not ones already idle when we connected.
                if (!firstState && sid !in waiting) notifyDone(sid, name, s.optString("activity"))
                live += "done:$sid"
            }
        }
        waiting.clear()
        waiting += nowWaiting
        firstState = false
        val nm = NotificationManagerCompat.from(this)
        shown.keys.filter { it !in live }.forEach { nm.cancel(shown.remove(it)!!) }
        updateStatus(
            when {
                needs > 0 -> "$needs waiting on you · ${p.active}"
                sessions.length() == 0 -> "Connected to ${p.active} · no sessions"
                else -> "Watching ${sessions.length()} session${if (sessions.length() == 1) "" else "s"} · ${p.active}"
            }
        )
    }

    private fun folderOf(s: JSONObject): String {
        val cwd = s.optString("cwd").trimEnd('\\', '/')
        return cwd.split('\\', '/').lastOrNull()?.takeIf { it.isNotEmpty() } ?: s.optString("repo").ifEmpty { "Session" }
    }

    @SuppressLint("MissingPermission")
    private fun notifyPending(p: Pairing, key: String, sid: String, name: String, pending: JSONObject) {
        val id = nextId++
        val kind = pending.optString("kind")
        val text = when (kind) {
            "question" -> pending.optJSONArray("questions")?.optJSONObject(0)?.optString("question") ?: "asks a question"
            "plan" -> "has a plan ready for you"
            else -> pending.optString("summary")
        }
        val title = when (kind) {
            "question" -> "$name asks a question"
            "plan" -> "$name has a plan"
            else -> "$name needs permission"
        }
        val b = NotificationCompat.Builder(this, CH_REQUESTS)
            .setSmallIcon(R.drawable.ic_stat_huddle)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(openApp(id))
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
        if (kind == "permission") {
            b.addAction(0, "Allow", ActionReceiver.intent(this, id, key, "allow"))
            b.addAction(0, "Deny", ActionReceiver.intent(this, id, key, "deny"))
        }
        shown[key] = id
        NotificationManagerCompat.from(this).notify(id, b.build())
    }

    @SuppressLint("MissingPermission")
    private fun notifyDone(sid: String, name: String, activity: String) {
        val id = nextId++
        shown["done:$sid"] = id
        NotificationManagerCompat.from(this).notify(
            id,
            NotificationCompat.Builder(this, CH_DONE)
                .setSmallIcon(R.drawable.ic_stat_huddle)
                .setContentTitle("$name is waiting for you")
                .setContentText(activity.ifEmpty { "Finished its turn" })
                .setContentIntent(openApp(id))
                .setAutoCancel(true)
                .build()
        )
    }

    private fun openApp(req: Int) = PendingIntent.getActivity(
        this, req, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    private fun status(text: String): Notification {
        val stop = PendingIntent.getService(
            this, 1, Intent(this, HuddleService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CH_STATUS)
            .setSmallIcon(R.drawable.ic_stat_huddle)
            .setContentTitle("Agent Huddle")
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openApp(0))
            .addAction(0, "Disconnect", stop)
            .build()
    }

    @SuppressLint("MissingPermission")
    private fun updateStatus(text: String) {
        if (lastStatus == text) return
        lastStatus = text
        NotificationManagerCompat.from(this).notify(ONGOING_ID, status(text))
    }

    private var lastStatus = ""

    private fun sleep(ms: Long) = try {
        Thread.sleep(ms)
    } catch (_: InterruptedException) {
    }

    companion object {
        const val ACTION_STOP = "stop"
        private const val ONGOING_ID = 1
        private var nextId = 100
        const val CH_REQUESTS = "requests"
        const val CH_DONE = "done"
        const val CH_STATUS = "status"

        fun start(ctx: Context) {
            ctx.startForegroundService(Intent(ctx, HuddleService::class.java))
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, HuddleService::class.java))
        }

        fun channels(ctx: Context) {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(CH_REQUESTS, "Needs you", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "Permission requests, questions and plans from your agents" }
            )
            nm.createNotificationChannel(
                NotificationChannel(CH_DONE, "Finished", NotificationManager.IMPORTANCE_DEFAULT)
                    .apply { description = "A session finished its turn and is waiting for you" }
            )
            nm.createNotificationChannel(
                NotificationChannel(CH_STATUS, "Connection", NotificationManager.IMPORTANCE_MIN)
                    .apply { description = "Shows that the app is connected to your computer" }
            )
        }
    }
}
