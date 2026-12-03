const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...SECURITY_HEADERS,
    },
  });
}

const encoder = new TextEncoder();

async function sha256Equal(a, b) {
  if (!a || !b) return false;
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(a))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(b))),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(left, right);
  }
  const va = new Uint8Array(left);
  const vb = new Uint8Array(right);
  let diff = va.length ^ vb.length;
  for (let i = 0; i < va.length; i++) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}

async function hmacSha256(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyIncomingAuth(request, rawBody, bodyObj, secret) {
  if (!secret) return { configured: false, ok: false };
  const sigAlg = (request.headers.get("X-Sig-Alg") || "").trim();
  if (sigAlg === "v1-hmac-sha256") {
    const ts = (request.headers.get("X-Timestamp") || "").trim();
    const nonce = (request.headers.get("X-Nonce") || "").trim();
    const sig = (request.headers.get("X-Signature-256") || "").trim().toLowerCase();
    const tsNum = Number(ts);
    if (!Number.isInteger(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300 || !sig) {
      return { configured: true, ok: false };
    }
    const msg = nonce ? `${ts}.${nonce}.${rawBody}` : `${ts}.${rawBody}`;
    const expected = await hmacSha256(secret, msg);
    return { configured: true, ok: await sha256Equal(sig, expected) };
  }
  return { configured: true, ok: await sha256Equal(bodyObj?.secret, secret) };
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    if (!env.WEBHOOK_SECRET || !env.INTERNAL_SECRET) {
      return jsonResponse({ error: "Server auth not configured" }, 500);
    }

    const rawBody = await request.text();
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400);
    }

    const auth = await verifyIncomingAuth(request, rawBody, body, env.WEBHOOK_SECRET);
    if (!auth.ok) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const signalId = `sig-${crypto.randomUUID()}`;
    const receivedAt = Date.now();

    const {
      action,
      ticker,
      strategy,
      timeframe,
      price,
      atr,
      rsi,
      regime,
      ivr,
      meta,
    } = body;

    const volRatio = meta?.vol_ratio ?? null;

    try {
      await env.DB.prepare(
        `INSERT INTO signals (id, received_at, action, ticker, strategy, timeframe, price, atr, rsi, regime, ivr, vol_ratio)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(signalId, receivedAt, action, ticker, strategy, timeframe, price, atr, rsi, regime, ivr, volRatio)
        .run();
    } catch (e) {
      console.error("D1 insert failed:", e.message);
      return jsonResponse({ error: "DB write failed" }, 500);
    }

    let forwardStatus = 0;
    try {
      const forwardPayload = {
        id: signalId,
        receivedAt,
        action,
        ticker,
        strategy,
        timeframe,
        price,
        atr,
        rsi,
        regime,
        ivr,
        volRatio,
        source: "tradingview",
      };
      const rawForward = JSON.stringify(forwardPayload);
      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = crypto.randomUUID();
      const signature = await hmacSha256(env.INTERNAL_SECRET, `${ts}.${nonce}.${rawForward}`);

      const botResponse = await fetch(env.BOT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature-256": signature,
          "X-Timestamp": ts,
          "X-Nonce": nonce,
          "X-Sig-Alg": "v1-hmac-sha256",
        },
        body: rawForward,
      });

      forwardStatus = botResponse.status;
    } catch (e) {
      console.error("Forward to bot failed:", e.message);
      forwardStatus = 0;
    }

    try {
      await env.DB.prepare(
        `UPDATE signals SET forwarded = 1, forward_status = ? WHERE id = ?`
      )
        .bind(forwardStatus, signalId)
        .run();
    } catch (e) {
      console.error("D1 update failed:", e.message);
    }

    return jsonResponse({
      ok: true,
      id: signalId,
      action,
      ticker,
      forwarded: forwardStatus,
      env: env.ENV,
    }, 200);
  },
};
