package com.jacksparrot.agenthuddle

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

/** Allow / Deny tapped on a notification: sends the decision to the widget. */
class ActionReceiver : BroadcastReceiver() {

    override fun onReceive(ctx: Context, intent: Intent) {
        val notifId = intent.getIntExtra(EXTRA_NOTIF, 0)
        val pendingId = intent.getStringExtra(EXTRA_PENDING) ?: return
        val kind = intent.getStringExtra(EXTRA_KIND) ?: return
        val done = goAsync()
        Thread {
            val p = Pairing.load(ctx)
            val ok = p != null && Pairing.post(
                p.api("decide"),
                JSONObject().put("pendingId", pendingId).put("decision", JSONObject().put("kind", kind))
            )
            val nm = NotificationManagerCompat.from(ctx)
            if (ok) nm.cancel(notifId) else failed(ctx, notifId)
            done.finish()
        }.start()
    }

    @SuppressLint("MissingPermission")
    private fun failed(ctx: Context, id: Int) {
        NotificationManagerCompat.from(ctx).notify(
            id,
            NotificationCompat.Builder(ctx, HuddleService.CH_REQUESTS)
                .setSmallIcon(R.drawable.ic_stat_huddle)
                .setContentTitle("Couldn't reach your computer")
                .setContentText("Open the app to answer, or answer on the computer.")
                .setAutoCancel(true)
                .build()
        )
    }

    companion object {
        private const val EXTRA_NOTIF = "notif"
        private const val EXTRA_PENDING = "pending"
        private const val EXTRA_KIND = "kind"

        fun intent(ctx: Context, notifId: Int, pendingId: String, kind: String): PendingIntent {
            val i = Intent(ctx, ActionReceiver::class.java)
                .putExtra(EXTRA_NOTIF, notifId)
                .putExtra(EXTRA_PENDING, pendingId)
                .putExtra(EXTRA_KIND, kind)
            val req = notifId * 2 + if (kind == "allow") 0 else 1
            return PendingIntent.getBroadcast(ctx, req, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
    }
}
