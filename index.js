/**
 * nonos Push Notification Server
 * --------------------------------
 * Standalone Express server — deploy to Render free tier.
 *
 * Responsibilities:
 *   1. Deliver Web Push messages to provided push subscriptions  (POST /push/send)
 *   2. Store push subscriptions for server-side water reminders  (POST /push/register)
 *   3. Send water-reminder pushes every 3 hours via node-cron    (automatic)
 *   4. Health endpoint for UptimeRobot keep-alive pings          (GET  /health)
 *
 * Keep-alive on Render free tier:
 *   Render free tier sleeps after ~15 min of inactivity, which would pause the
 *   water-reminder cron job.  Use a free UptimeRobot monitor to GET /health
 *   every 5 minutes so the server stays awake 24/7.
 */

"use strict";

const express  = require("express");
const cors     = require("cors");
const webpush  = require("web-push");
const cron     = require("node-cron");

/* ── Environment ──────────────────────────────────────────── */
const PORT           = parseInt(process.env.PORT ?? "3001", 10);
const VAPID_PUBLIC   = process.env.VAPID_PUBLIC_KEY  ?? "BGl3HhMUtChBTmhD9OAPT_J7ChEjtN3c7kQEaTi3DdXD2Y3FYFJpwgU-2dfRg6j-VSS-thfiZfDu6fGwTrjnOc4";
const VAPID_PRIVATE  = process.env.VAPID_PRIVATE_KEY ?? "p38sNSmc3rijTKW4en3wiNorxpUn5mOx19AZW2tGA4U";
const VAPID_EMAIL    = process.env.VAPID_EMAIL        ?? "mailto:nonos@nonos.app";
const PUSH_SECRET    = process.env.PUSH_SECRET        ?? "";
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "*").split(",").map(s => s.trim());

webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC, VAPID_PRIVATE);

/* ── In-memory subscription store ────────────────────────────
 * Map<uid, { subscription: PushSubscriptionJSON, registeredAt: number }>
 * Re-populated each time users open the app with push enabled.
 * Survives Render restarts only until the server instance recycles.
 * That is fine: users who open the app will re-register automatically.
 * ─────────────────────────────────────────────────────────── */
const subscriptions = new Map();

/* ── Express setup ───────────────────────────────────────── */
const app = express();

app.use(cors({
  origin: ALLOWED_ORIGINS.includes("*") ? "*" : ALLOWED_ORIGINS,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "X-Push-Secret"],
}));

app.use(express.json({ limit: "512kb" }));

/* ── Auth middleware (optional shared secret) ─────────────── */
function checkSecret(req, res, next) {
  if (!PUSH_SECRET) { next(); return; }
  const sent = req.headers["x-push-secret"] ?? req.body?.secret;
  if (sent !== PUSH_SECRET) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

/* ── Routes ──────────────────────────────────────────────── */

/** Health check — ping this with UptimeRobot every 5 minutes */
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    subscribers: subscriptions.size,
    uptime: Math.floor(process.uptime()),
  });
});

/**
 * POST /push/register
 * Body: { uid: string, subscription: PushSubscriptionJSON, secret?: string }
 *
 * Called by the frontend when the user enables push notifications.
 * Stores the subscription so the server-side cron can send water reminders.
 */
app.post("/push/register", checkSecret, (req, res) => {
  const { uid, subscription } = req.body ?? {};
  if (!uid || !subscription?.endpoint || !subscription?.keys) {
    res.status(400).json({ error: "uid and subscription (with endpoint + keys) are required" });
    return;
  }
  subscriptions.set(uid, { subscription, registeredAt: Date.now() });
  console.log(`[push] Registered subscription for uid=${uid} (total: ${subscriptions.size})`);
  res.json({ ok: true, subscribers: subscriptions.size });
});

/**
 * POST /push/send
 * Body: { subscriptions: PushSubscriptionJSON[], title: string, body: string, tag?: string, secret?: string }
 *
 * Called by the frontend to deliver a push notification to a list of
 * subscriptions (e.g., all members of a room).  The frontend fetches
 * subscriptions from Firestore; this server only handles WebPush delivery.
 */
app.post("/push/send", checkSecret, async (req, res) => {
  const { subscriptions: subs, title, body, tag } = req.body ?? {};

  if (!Array.isArray(subs) || subs.length === 0) {
    res.json({ sent: 0, failed: 0 });
    return;
  }
  if (typeof title !== "string" || typeof body !== "string") {
    res.status(400).json({ error: "title and body are required strings" });
    return;
  }

  const payload = JSON.stringify({ title, body, tag: tag ?? "nonos" });

  const results = await Promise.allSettled(
    subs.map(sub => webpush.sendNotification(sub, payload))
  );

  const sent   = results.filter(r => r.status === "fulfilled").length;
  const failed = results.length - sent;

  // Log failed endpoints for debugging
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      const status = r.reason?.statusCode;
      const msg    = r.reason?.message ?? String(r.reason);
      console.warn(`[push] Delivery failed sub[${i}] endpoint=${subs[i]?.endpoint?.slice(-20)} status=${status} msg=${msg}`);
    }
  });

  console.log(`[push] /push/send sent=${sent} failed=${failed}`);
  res.json({ sent, failed });
});

/* ── Water reminder cron: fires every 3 hours ─────────────────────────
 * Sends to ALL registered subscriptions (water is a personal reminder,
 * not room-scoped).  Render free tier may sleep — keep alive with
 * UptimeRobot pinging GET /health every 5 minutes.
 * ─────────────────────────────────────────────────────────────────── */
async function sendWaterReminders() {
  if (subscriptions.size === 0) return;
  console.log(`[push] Water reminder cron firing for ${subscriptions.size} subscribers`);

  const payload = JSON.stringify({
    title: "💧 Water Reminder",
    body:  "Time to drink some water! Stay hydrated.",
    tag:   "water-reminder",
  });

  let sent = 0, failed = 0, expired = [];

  for (const [uid, { subscription }] of subscriptions.entries()) {
    try {
      await webpush.sendNotification(subscription, payload);
      sent++;
    } catch (err) {
      failed++;
      // 404 / 410 = subscription expired; remove it
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        expired.push(uid);
      }
    }
  }

  // Clean up dead subscriptions
  for (const uid of expired) {
    subscriptions.delete(uid);
    console.log(`[push] Removed expired subscription uid=${uid}`);
  }

  console.log(`[push] Water reminders done: sent=${sent} failed=${failed} removed=${expired.length}`);
}

// Every 3 hours: "0 */3 * * *"
cron.schedule("0 */3 * * *", sendWaterReminders);
console.log("[push] Water reminder cron scheduled (every 3 hours)");

/* ── Start ───────────────────────────────────────────────── */
app.listen(PORT, () => {
  console.log(`[push] nonos push server running on port ${PORT}`);
  console.log(`[push] VAPID public key: ${VAPID_PUBLIC.slice(0, 20)}...`);
  console.log(`[push] CORS origins: ${ALLOWED_ORIGINS.join(", ")}`);
  console.log(`[push] Push secret: ${PUSH_SECRET ? "configured" : "DISABLED (set PUSH_SECRET env var!)"}`);
});
