package com.jacksparrot.agenthuddle

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.JavascriptInterface
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning

/**
 * Shows the widget's own UI, served by the computer it's paired with, in a WebView. Pairing is a QR scan;
 * the background service keeps notifications coming when the app is closed.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var panel: LinearLayout
    private lateinit var title: TextView
    private lateinit var message: TextView
    private lateinit var primary: Button
    private lateinit var secondary: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildUi()
        askNotifications()
        if (Pairing.load(this) == null) showScan() else connect()
    }

    override fun onResume() {
        super.onResume()
        // Coming back after a long time in the background: the page reconnects on its own, but make sure it's loaded.
        if (web.visibility == View.VISIBLE && web.url == null) connect()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildUi() {
        val root = FrameLayout(this).apply { setBackgroundColor(BG) }
        web = WebView(this).apply {
            setBackgroundColor(BG)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            // Honour the page's viewport width so the widget UI scales up to fill the screen.
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.mediaPlaybackRequiresUserGesture = false
            visibility = View.GONE
            addJavascriptInterface(Bridge(), "AndroidHuddle")
            webViewClient = object : WebViewClient() {
                override fun onReceivedError(view: WebView, req: WebResourceRequest, err: WebResourceError) {
                    if (req.isForMainFrame) showError("Couldn't load Agent Huddle from your computer (${err.description}).")
                }
            }
        }
        root.addView(web, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

        val pad = dp(28)
        panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
        }
        title = TextView(this).apply {
            setTextColor(INK)
            textSize = 20f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        }
        message = TextView(this).apply {
            setTextColor(MUTED)
            textSize = 14.5f
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(22))
        }
        primary = Button(this).apply {
            setBackgroundColor(LIME)
            setTextColor(Color.BLACK)
            isAllCaps = false
            textSize = 15f
        }
        secondary = Button(this, null, android.R.attr.borderlessButtonStyle).apply {
            setTextColor(MUTED)
            isAllCaps = false
        }
        panel.addView(title, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        panel.addView(message, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        panel.addView(primary, LinearLayout.LayoutParams(MATCH_PARENT, dp(50)))
        panel.addView(secondary, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8) })
        root.addView(panel, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        // Android 15 draws apps edge to edge: keep the content clear of the status and navigation bars.
        root.setOnApplyWindowInsetsListener { v, insets ->
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        setContentView(root)
    }

    private fun showPanel(t: String, m: String, primaryText: String, onPrimary: () -> Unit, secondaryText: String? = null, onSecondary: (() -> Unit)? = null) {
        web.visibility = View.GONE
        panel.visibility = View.VISIBLE
        title.text = t
        message.text = m
        primary.text = primaryText
        primary.setOnClickListener { onPrimary() }
        secondary.visibility = if (secondaryText != null) View.VISIBLE else View.GONE
        secondary.text = secondaryText ?: ""
        secondary.setOnClickListener { onSecondary?.invoke() }
    }

    private fun showScan(note: String? = null) = showPanel(
        "Pair with your computer",
        (note?.let { "$it\n\n" } ?: "") +
            "On the computer: tray icon → Phone access, then Connect a phone (QR). The phone must be on the same Wi-Fi.",
        "Scan QR", ::scan
    )

    private fun showError(m: String) = showPanel(
        "Not connected", "$m\n\nIs the computer on, on the same Wi-Fi, with Agent Huddle running and phone access on?",
        "Retry", ::connect, "Pair with another computer", ::scan
    )

    private fun scan() {
        val opts = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        GmsBarcodeScanning.getClient(this, opts).startScan()
            .addOnSuccessListener { code ->
                val p = Pairing.parse(code.rawValue ?: "")
                if (p == null) showScan("That QR isn't an Agent Huddle pairing code.")
                else {
                    p.save(this)
                    connect()
                }
            }
            .addOnFailureListener { e -> showScan("Couldn't open the scanner: ${e.message}") }
    }

    private fun connect() {
        val saved = Pairing.load(this) ?: return showScan()
        showPanel("Connecting…", "Looking for your computer at ${saved.hosts.joinToString(", ")}", "Cancel", { showScan() })
        Thread {
            val (p, reach) = saved.resolve()
            runOnUiThread {
                when {
                    p != null -> {
                        p.save(this)
                        panel.visibility = View.GONE
                        web.visibility = View.VISIBLE
                        web.loadUrl(p.pageUrl())
                        HuddleService.start(this)
                    }
                    reach == Pairing.Reach.UNPAIRED -> {
                        HuddleService.stop(this)
                        Pairing.clear(this)
                        showScan("The pairing was reset on the computer.")
                    }
                    else -> showError("Couldn't reach ${saved.hosts.joinToString(" or ")}.")
                }
            }
        }.start()
    }

    private fun askNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        moveTaskToBack(true)
    }

    private inner class Bridge {
        @JavascriptInterface
        fun rescan() = runOnUiThread { scan() }
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    companion object {
        private val BG = Color.parseColor("#0B0B0E")
        private val INK = Color.parseColor("#F2F2F3")
        private val MUTED = Color.parseColor("#8D8F98")
        private val LIME = Color.parseColor("#D4F53C")
    }
}
