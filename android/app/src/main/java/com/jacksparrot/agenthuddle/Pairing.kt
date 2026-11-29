package com.jacksparrot.agenthuddle

import android.content.Context
import android.net.Uri
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Which computer this phone is paired with: the addresses from the QR and its pairing token. */
data class Pairing(val hosts: List<String>, val port: Int, val token: String, val active: String = hosts.first()) {

    val base get() = "http://$active:$port"
    fun pageUrl() = "$base/?t=${Uri.encode(token)}"
    fun api(path: String) = "$base/api/$path?t=${Uri.encode(token)}"

    fun save(ctx: Context) {
        prefs(ctx).edit()
            .putString("hosts", hosts.joinToString(","))
            .putInt("port", port)
            .putString("token", token)
            .putString("active", active)
            .apply()
    }

    enum class Reach { OK, UNPAIRED, UNREACHABLE }

    /**
     * Finds an address that answers, trying the last one that worked first. The computer may have more than
     * one network adapter, or a new address from the router since the QR was scanned.
     */
    fun resolve(): Pair<Pairing?, Reach> {
        var sawUnpaired = false
        for (h in listOf(active) + hosts.filter { it != active }) {
            val p = copy(active = h)
            when (ping(p.api("ping"))) {
                200 -> return p to Reach.OK
                401 -> sawUnpaired = true
            }
        }
        return null to if (sawUnpaired) Reach.UNPAIRED else Reach.UNREACHABLE
    }

    companion object {
        private fun prefs(ctx: Context) = ctx.getSharedPreferences("pairing", Context.MODE_PRIVATE)

        fun load(ctx: Context): Pairing? {
            val p = prefs(ctx)
            val hosts = p.getString("hosts", null)?.split(',')?.filter { it.isNotBlank() } ?: return null
            val token = p.getString("token", null) ?: return null
            if (hosts.isEmpty()) return null
            val active = p.getString("active", null)?.takeIf { it in hosts } ?: hosts.first()
            return Pairing(hosts, p.getInt("port", 47340), token, active)
        }

        fun clear(ctx: Context) = prefs(ctx).edit().clear().apply()

        /** The QR holds `http://<ip>:<port>/?t=<token>&alt=<ip2>,<ip3>`. */
        fun parse(text: String): Pairing? {
            val uri = runCatching { Uri.parse(text.trim()) }.getOrNull() ?: return null
            if (uri.scheme != "http" || uri.host.isNullOrBlank()) return null
            val token = uri.getQueryParameter("t")?.takeIf { it.length >= 16 } ?: return null
            val alt = uri.getQueryParameter("alt")?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() } ?: emptyList()
            val port = if (uri.port > 0) uri.port else 80
            return Pairing((listOf(uri.host!!) + alt).distinct(), port, token)
        }

        fun ping(url: String, timeoutMs: Int = 1500): Int = try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = timeoutMs
            c.readTimeout = timeoutMs
            val code = c.responseCode
            c.disconnect()
            code
        } catch (_: Exception) {
            -1
        }

        fun post(url: String, body: JSONObject): Boolean = try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.requestMethod = "POST"
            c.connectTimeout = 3000
            c.readTimeout = 5000
            c.doOutput = true
            c.setRequestProperty("content-type", "application/json")
            c.outputStream.use { it.write(body.toString().toByteArray()) }
            val ok = c.responseCode == 200
            c.disconnect()
            ok
        } catch (_: Exception) {
            false
        }
    }
}
