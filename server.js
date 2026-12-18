import crypto from "crypto";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import "dotenv/config";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const paidOrders = new Map();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

async function sendOwnerNotification(bodyText) {
  const {
    TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID,
    TWILIO_SID,
    TWILIO_TOKEN,
    TWILIO_FROM,
    OWNER_PHONE,
  } = process.env;

  let sent = false;

  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    const tgResp = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text: bodyText,
        }),
      }
    );
    if (!tgResp.ok) {
      const errText = await tgResp.text();
      console.error(`Telegram error ${tgResp.status}: ${errText}`);
    } else {
      sent = true;
    }
  }

  if (TWILIO_SID && TWILIO_TOKEN && TWILIO_FROM && OWNER_PHONE) {
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString("base64");
    const payload = new URLSearchParams({
      To: OWNER_PHONE,
      From: TWILIO_FROM,
      Body: bodyText,
    });
    const smsResp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: payload,
      }
    );
    if (!smsResp.ok) {
      const errText = await smsResp.text();
      console.error(`Twilio error ${smsResp.status}: ${errText}`);
    } else {
      sent = true;
    }
  }

  if (!sent) {
    console.warn("Notification skipped: configure TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID.");
  }
}

function sortObjectKeys(obj) {
  if (Array.isArray(obj)) return obj.map(sortObjectKeys);
  if (obj && typeof obj === "object") {
    return Object.keys(obj)
      .sort()
      .reduce((acc, key) => {
        acc[key] = sortObjectKeys(obj[key]);
        return acc;
      }, {});
  }
  return obj;
}

app.post("/api/payments/ltc/create", async (req, res) => {
  try {
    const apiKey = process.env.NOWPAYMENTS_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ error: "LTC gateway is not configured yet." });
    }

    const amountSar = Number(req.body?.amountSar);
    if (!Number.isFinite(amountSar) || amountSar <= 0) {
      return res.status(400).json({ error: "Invalid amountSar." });
    }

    const orderId = `MYRON-LTC-${Date.now()}`;
    const baseUrl = `${req.protocol}://${req.get("host")}`;

    const response = await fetch("https://api.nowpayments.io/v1/invoice", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        price_amount: amountSar,
        price_currency: "sar",
        pay_currency: "ltc",
        order_id: orderId,
        order_description: "MYRON STORE Order",
        ipn_callback_url: `${baseUrl}/webhooks/ltc`,
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return res.status(502).json({ error: "Failed to create LTC invoice.", details: data });
    }

    return res.json({
      orderId,
      invoiceUrl: data.invoice_url || data.payment_url || null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/webhooks/ltc", async (req, res) => {
  try {
    const secret = process.env.NOWPAYMENTS_IPN_SECRET;
    const sig = req.header("x-nowpayments-sig");
    if (!secret || !sig) return res.status(401).send("Unauthorized");

    const canonical = JSON.stringify(sortObjectKeys(req.body));
    const expected = crypto.createHmac("sha512", secret).update(canonical).digest("hex");

    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).send("Invalid signature");
    }

    const { order_id, payment_status, pay_amount } = req.body || {};
    if (order_id && ["confirmed", "finished"].includes(payment_status) && !paidOrders.has(order_id)) {
      paidOrders.set(order_id, { method: "LTC", at: new Date().toISOString() });
      await sendOwnerNotification(`MYRON STORE: تأكد دفع LTC للطلب ${order_id} (${pay_amount ?? ""} LTC).`);
    }

    return res.status(200).send("OK");
  } catch (err) {
    console.error(err);
    return res.status(500).send("Webhook error");
  }
});

app.post("/api/payments/likecard/confirm", async (req, res) => {
  try {
    const token = req.header("x-internal-token");
    if (!process.env.INTERNAL_LIKERCARD_TOKEN || token !== process.env.INTERNAL_LIKERCARD_TOKEN) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { orderId, amountSar } = req.body || {};
    if (!orderId || typeof orderId !== "string") {
      return res.status(400).json({ error: "orderId is required" });
    }

    if (paidOrders.has(orderId)) {
      return res.json({ ok: true, duplicate: true });
    }

    paidOrders.set(orderId, { method: "LIKECARD", amountSar, at: new Date().toISOString() });
    await sendOwnerNotification(`MYRON STORE: تم تأكيد دفع لايك كارد للطلب ${orderId} (${amountSar ?? ""} SAR).`);
    return res.json({ ok: true, orderId });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to confirm LikeCard payment." });
  }
});

app.listen(PORT, () => {
  console.log(`MYRON STORE running on port ${PORT}`);
});
