// Vercel serverless function: POST /api/rfi
// Receives the prospectus (RFI) form and sends the lead to Align360's Custom Form webhook.
//
// Environment variables (Vercel → Project → Settings → Environment Variables):
//   ALIGN360_SECRET        Custom Form secret token (sent as X-Align360-Secret). Required. Never put it in code.
//   ALIGN360_WEBHOOK_URL   optional: overrides the webhook URL below
//   ALIGN360_FORM_ID       optional: overrides the Form ID below
//   BACKUP_WEBHOOK_URL     optional: second destination for a copy of every lead
//                          (e.g. a Google Sheets Apps Script URL or Slack/Teams webhook)

// Align360 Custom Form webhook (CRM Settings → Integrations → Custom Form)
const WEBHOOK_URL = process.env.ALIGN360_WEBHOOK_URL ||
  "https://align360.ai/backend/api/v1/webhooks/custom-forms/f9ee9640876787255308777c";
const FORM_ID = process.env.ALIGN360_FORM_ID || "oau-rfi"; // must match the Form ID registered in Align360

// Fixed CRM values: confirm with the developers, then fill in. Empty = not sent.
const FIXED_FIELDS = {
  source: "",        // Lead Source (maps automatically), e.g. "OAU eCampus Website - RFI"
  tag: "",
  contact_type: "",  // e.g. "Lead"
};

const MAX = { name: 60, email: 120, phone: 25, text: 200, url: 500 };
const PHONE_RE = /^\+?[0-9]{7,15}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const b = typeof req.body === "string" ? safeParse(req.body) : req.body || {};

  // Spam trap: bots fill the hidden "company" field. Pretend success, send nothing.
  if (str(b.company, 100)) return res.status(200).json({ ok: true });

  const lead = {
    first_name: str(b.first_name, MAX.name),
    last_name: str(b.last_name, MAX.name),
    email: str(b.email, MAX.email).toLowerCase(),
    phone: str(b.phone, MAX.phone),
    whatsapp: str(b.whatsapp, MAX.phone) || str(b.phone, MAX.phone), // WhatsApp optional: defaults to phone
    programme: str(b.programme, MAX.text),
    country: str(b.country, MAX.text),
  };

  const missing = Object.entries(lead).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length || !EMAIL_RE.test(lead.email) || !PHONE_RE.test(lead.phone) || !PHONE_RE.test(lead.whatsapp) || b.consent !== true) {
    return res.status(400).json({ ok: false, error: "Invalid form data", missing });
  }

  const now = new Date().toISOString();
  const payload = {
    form_id: FORM_ID,
    submission_id: str(b.submission_id, 80) || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    ...lead,
    time_zone: str(b.time_zone, 60),
    source_url: str(b.source_url, MAX.url),
    user_ip: (req.headers["x-forwarded-for"] || "").split(",")[0].trim(),
    entry_date: now,
    lead_created_date: now,
    consent: "yes",
    utm_source: str(b.utm_source, MAX.text),
    utm_medium: str(b.utm_medium, MAX.text),
    utm_campaign: str(b.utm_campaign, MAX.text),
    utm_content: str(b.utm_content, MAX.text),
    utm_term: str(b.utm_term, MAX.text),
  };
  for (const [k, v] of Object.entries(FIXED_FIELDS)) if (v) payload[k] = v;

  // Send to Align360 and the optional backup copy at the same time.
  const [crm] = await Promise.allSettled([sendToCrm(payload), sendBackup(payload)]);

  if (crm.status === "fulfilled" && crm.value.ok) {
    return res.status(200).json({ ok: true });
  }

  // CRM call failed: keep the full lead in Vercel logs (and the backup copy, if set),
  // then still let the visitor download the prospectus.
  console.error("ALIGN360_SYNC_FAILED", JSON.stringify({
    status: crm.status === "fulfilled" ? crm.value.status : String(crm.reason),
    detail: crm.status === "fulfilled" ? crm.value.body : undefined,
    lead: payload,
  }));
  return res.status(200).json({ ok: true, queued: true });
};

async function sendToCrm(payload) {
  const url = WEBHOOK_URL;
  const secret = process.env.ALIGN360_SECRET;
  if (!secret) return { ok: false, status: "ALIGN360_SECRET not set" };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Align360-Secret": secret },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      if (r.status === 202 || r.ok) return { ok: true, status: r.status }; // 202 = saved and queued
      // 401 = wrong secret, 400 = not JSON or missing form_id: retrying won't help
      if (r.status < 500) return { ok: false, status: r.status, body: (await r.text()).slice(0, 300) };
    } catch (e) {
      if (attempt === 2) return { ok: false, status: e.name };
    }
  }
  return { ok: false, status: "5xx after retry" };
}

async function sendBackup(payload) {
  const url = process.env.BACKUP_WEBHOOK_URL;
  if (!url) return;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
}

function safeParse(s) {
  try { return JSON.parse(s); } catch { return {}; }
}
