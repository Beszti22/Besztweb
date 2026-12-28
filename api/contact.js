// /api/contact.js — Besztweb contact & quote request handler (Vercel Serverless Function)
// Sends inquiry emails via Resend (https://resend.com) to szia.besztweb@gmail.com
// and sends an automatic confirmation email to the user.
//
// Multi-layer anti-spam protection:
//   0. Cloudflare Turnstile verification (active automatically when TURNSTILE_SECRET_KEY is set in Vercel)
//   1. Origin / Referer check (blocks direct cross-origin/scripted POSTs)
//   2. Realistic honeypot fields (`website`, `botcheck`)
//   3. Time-trap (< 2.5s or > 24h) + JS challenge token (`_tk`) + interaction signal (`_hi`)
//   4. Content & link heuristics (blocks URLs in name, multiple URLs, redirectors like share.google, HTML/BBCode, spam/phish keywords, Cyrillic spam)
//   5. In-memory IP & email rate limiting (per warm lambda instance)

const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_PER_IP = 3;
const MAX_PER_EMAIL = 2;
const MIN_SUBMIT_MS = 2500; // 2.5 seconds
const MAX_SUBMIT_MS = 24 * 60 * 60 * 1000; // 24 hours

const ipHits = new Map();
const emailHits = new Map();

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function computeToken(ts, email) {
  const raw = String(ts) + '|bw26|' + String(email || '').trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function isAllowedOrigin(req) {
  const origin = String(req.headers.origin || '').toLowerCase();
  const referer = String(req.headers.referer || '').toLowerCase();
  const source = origin || referer;
  if (!source) return false;

  const allowedPatterns = [
    /^https:\/\/(www\.)?beszterczey\.com(\/|$)/,
    /^https:\/\/besztweb[a-z0-9-]*\.vercel\.app(\/|$)/,
    /^http:\/\/localhost(:\d+)?(\/|$)/,
    /^http:\/\/127\.0\.0\.1(:\d+)?(\/|$)/
  ];
  return allowedPatterns.some((re) => re.test(source));
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown');
}

function checkRateLimit(map, key, maxHits, now) {
  if (!key || key === 'unknown') return false;
  if (map.size > 500) {
    for (const [k, list] of map.entries()) {
      const fresh = list.filter((t) => now - t < RATE_WINDOW_MS);
      if (fresh.length === 0) map.delete(k);
      else map.set(k, fresh);
    }
  }
  const prev = (map.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= maxHits) {
    map.set(key, prev);
    return true;
  }
  prev.push(now);
  map.set(key, prev);
  return false;
}

async function verifyTurnstile(token, ip, secretKey) {
  if (!token) return { success: false, codes: ['missing-input-response'] };
  const params = new URLSearchParams();
  params.append('secret', secretKey);
  params.append('response', String(token));
  if (ip && ip !== 'unknown') {
    params.append('remoteip', ip);
  }
  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });
  const data = await resp.json().catch(() => ({}));
  return { success: Boolean(data.success), codes: data['error-codes'] || [] };
}

function detectSpamContent({ name, email, message }) {
  const nameStr = String(name || '').trim();
  const msgStr = String(message || '').trim();
  const combinedLower = (nameStr + ' ' + msgStr).toLowerCase();

  // 1. Length sanity
  if (nameStr.length > 120) return 'name_too_long';
  if (msgStr.length < 4 || msgStr.length > 4000) return 'message_length_invalid';

  // 2. URLs or domains in the name field (classic spammer pattern)
  if (/(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|click|info|biz|io|me|ly)\b)/i.test(nameStr)) {
    return 'url_in_name';
  }

  // 3. HTML, BBCode, or spam arrow-wrapped links (e.g. "> https://... <<")
  if (/(<a\s+href|\[url=|\[link=|<script|<iframe|>\s*https?:\/\/|https?:\/\/[^\s]+\s*<<)/i.test(msgStr)) {
    return 'markup_or_arrow_link';
  }

  // 4. URL shorteners, redirectors (including share.google), messaging spam links & high-risk spam TLDs
  const blockedDomains = /(share\.google|forms\.gle|docs\.google\.com\/forms|sites\.google\.com|bit\.ly|tinyurl\.com|tiny\.cc|t\.me\/|wa\.me\/|rb\.gy|cutt\.ly|shorturl\.at|short\.io|rebrand\.ly|goo\.gl|goo\.su|ow\.ly|is\.gd|v\.gd|u\.to|clck\.ru|surl\.li|lnkd\.in|qrco\.de|snip\.ly|bl\.ink|buff\.ly|telegra\.ph|linktr\.ee|t\.co\/|\.[a-z0-9-]+\.(ru|xyz|top|icu|click|loan|gq|tk|ml|cf|pw)\b)/i;
  if (blockedDomains.test(combinedLower)) {
    return 'blocked_domain_or_shortener';
  }

  // 5. Count URLs in message (allow at most 1 clean URL, e.g. client's own site)
  const urlMatches = msgStr.match(/(https?:\/\/[^\s]+|www\.[^\s]+)/gi) || [];
  if (urlMatches.length >= 2) {
    return 'too_many_urls';
  }

  // 6. Common spam & phishing phrases (SEO/crypto/gambling/adult/promo-bot templates)
  const spamKeywords = [
    /\bseo\s+(service|expert|agency|package|audit|ranking)/i,
    /\bfirst\s+page\s+of\s+google\b/i,
    /\bbuy\s+backlinks\b/i,
    /\bguest\s+post(ing|s)?\b/i,
    /\blink\s+building\b/i,
    /\bdomain\s+authority\b/i,
    /\bincrease\s+(your\s+)?(website\s+)?traffic\b/i,
    /\brank\s+your\s+(site|website)\b/i,
    /\b(crypto|bitcoin|usdt|forex|binary\s+options|trading\s+bot)\b/i,
    /\b(casino|gambling|slot\s+machine|betting|poker)\b/i,
    /\b(viagra|cialis|porn|xxx|escort|adult\s+dating|onlyfans)\b/i,
    /\b(make\s+money\s+online|passive\s+income|free\s+money|loan\s+offer|quick\s+cash)\b/i,
    /\b(whatsapp\s+me|contact\s+me\s+on\s+telegram|dm\s+me\s+on)\b/i,
    /\b(click\s+here\s+to\s+claim|unsubscribe\s+here|opt[\s-]out)\b/i,
    /\b(reveal\s+a\s+special|new\s+benefit\s+with\s+you\s+in\s+mind|uncover\s+more|claim\s+your\s+(reward|prize|bonus|gift)|selected\s+for\s+you|exclusive\s+reward)\b/i
  ];
  for (const re of spamKeywords) {
    if (re.test(combinedLower)) {
      return 'spam_keyword';
    }
  }

  // 7. Cyrillic spam (Besztweb is HU/EN only)
  const cyrillicMatches = msgStr.match(/[\u0400-\u04FF]/g) || [];
  if (cyrillicMatches.length >= 6) {
    return 'cyrillic_spam';
  }

  // 8. Gibberish / random-case bot strings (e.g. "xK9pQmVzRtLwN" with no spaces in long name/msg)
  if (nameStr.length >= 18 && !/\s/.test(nameStr) && /[A-Z].*[a-z].*[A-Z]/.test(nameStr)) {
    return 'gibberish_name';
  }

  return null;
}

module.exports = async (req, res) => {
  // Public config endpoint for Cloudflare Turnstile Site Key (no secrets exposed)
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json({
      turnstileSiteKey: (process.env.TURNSTILE_SITE_KEY || '').trim()
    });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  // Layer 1: Origin / Referer check
  if (!isAllowedOrigin(req)) {
    console.warn('[SPAM BLOCKED] disallowed_origin:', {
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      ip: getClientIp(req)
    });
    return res.status(200).json({ ok: true });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  const { name, email, phone, service, message, website, botcheck, lang, _ts, _tk, _hi, cfTurnstileToken } = body;
  const ip = getClientIp(req);

  // Layer 2: Honeypot check (both new realistic `website` and legacy `botcheck`)
  if (website || botcheck) {
    console.warn('[SPAM BLOCKED] honeypot_triggered:', { ip, email });
    return res.status(200).json({ ok: true });
  }

  // Validate required fields
  if (!name || !email || !message) {
    return res.status(400).json({ ok: false, error: 'missing_fields' });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailPattern.test(cleanEmail)) {
    return res.status(400).json({ ok: false, error: 'invalid_email' });
  }

  // Layer 0 / Cloudflare Turnstile verification (enforced whenever TURNSTILE_SECRET_KEY is configured)
  const turnstileSecret = (process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (turnstileSecret) {
    try {
      const check = await verifyTurnstile(cfTurnstileToken, ip, turnstileSecret);
      if (!check.success) {
        console.warn('[SPAM BLOCKED] turnstile_failed:', { ip, email: cleanEmail, codes: check.codes });
        return res.status(403).json({ ok: false, error: 'turnstile_failed' });
      }
    } catch (tsErr) {
      console.error('Turnstile verification error:', tsErr);
      return res.status(502).json({ ok: false, error: 'turnstile_error' });
    }
  }

  // Layer 3: Time-trap + JS token + interaction check
  const now = Date.now();
  const loadedAt = Number(_ts);
  const elapsed = now - loadedAt;
  const expectedToken = computeToken(_ts, cleanEmail);

  if (
    !loadedAt ||
    !Number.isFinite(loadedAt) ||
    elapsed < MIN_SUBMIT_MS ||
    elapsed > MAX_SUBMIT_MS ||
    String(_tk || '') !== expectedToken ||
    _hi !== 1
  ) {
    console.warn('[SPAM BLOCKED] timing_or_token_failed:', {
      ip,
      email: cleanEmail,
      elapsed,
      tokenMatch: String(_tk || '') === expectedToken,
      interacted: _hi
    });
    return res.status(200).json({ ok: true });
  }

  // Layer 4: Content & link spam heuristics
  const spamReason = detectSpamContent({ name, email: cleanEmail, message });
  if (spamReason) {
    console.warn('[SPAM BLOCKED] content_heuristic:', {
      reason: spamReason,
      ip,
      email: cleanEmail,
      name: String(name).slice(0, 60)
    });
    return res.status(200).json({ ok: true });
  }

  // Layer 5: In-memory IP & email rate limiting
  if (checkRateLimit(ipHits, ip, MAX_PER_IP, now) || checkRateLimit(emailHits, cleanEmail, MAX_PER_EMAIL, now)) {
    console.warn('[SPAM BLOCKED] rate_limited:', { ip, email: cleanEmail });
    return res.status(429).json({ ok: false, error: 'rate_limited' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  const toAddress = process.env.CONTACT_TO_EMAIL || 'szia.besztweb@gmail.com';

  // Format and sanitize fromAddress to avoid Resend 422 validation errors
  let rawFrom = (process.env.CONTACT_FROM_EMAIL || '').trim();
  let fromAddress = 'Besztweb Ajánlatkérés <onboarding@resend.dev>';
  if (rawFrom) {
    if (rawFrom.startsWith('<') && rawFrom.endsWith('>')) {
      fromAddress = `Besztweb ${rawFrom}`;
    } else if (!rawFrom.includes('<') && rawFrom.includes('@')) {
      fromAddress = `Besztweb <${rawFrom}>`;
    } else {
      fromAddress = rawFrom;
    }
  }

  // Demo / preview mode if RESEND_API_KEY is not yet set in Vercel
  if (!apiKey) {
    console.warn(
      'RESEND_API_KEY is not configured in Vercel environment variables. Running in demo mode:',
      { name, email: cleanEmail, phone, service, message }
    );
    return res.status(200).json({ ok: true, demo: true });
  }

  const safeName = escapeHtml(name);
  const safeEmail = escapeHtml(cleanEmail);
  const safePhone = escapeHtml(phone || 'Nincs megadva');
  const safeService = escapeHtml(service || 'Nincs megadva');
  const safeMessage = escapeHtml(message).replace(/\n/g, '<br>');
  const dateFormatted = new Date().toLocaleString('hu-HU', { timeZone: 'Europe/Budapest' });

  // 1. Notification email to Kristóf (szia.besztweb@gmail.com)
  const notifyHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #0e1116; color: #f2f0ea; margin: 0; padding: 24px; }
        .card { max-width: 600px; margin: 0 auto; background-color: #14171c; border: 1px solid #2a2f3a; border-radius: 12px; overflow: hidden; }
        .header { background: linear-gradient(135deg, #1b1f27 0%, #14171c 100%); padding: 28px; border-bottom: 3px solid #3e7bff; }
        .badge { display: inline-block; padding: 4px 10px; border-radius: 4px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; background: #e8384f; color: #fff; margin-bottom: 12px; }
        h1 { margin: 0; font-size: 22px; color: #f2f0ea; font-weight: 700; }
        .content { padding: 28px; }
        .meta-table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
        .meta-table td { padding: 10px 0; border-bottom: 1px solid #2a2f3a; font-size: 14px; }
        .meta-label { color: #9aa0ac; width: 140px; font-weight: 500; }
        .meta-val { color: #f2f0ea; font-weight: 600; }
        .meta-val a { color: #3e7bff; text-decoration: none; }
        .message-box { background: #1b1f27; border-left: 3px solid #3e7bff; border-radius: 6px; padding: 18px; margin-top: 20px; }
        .message-title { font-size: 13px; font-weight: 600; color: #9aa0ac; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; }
        .message-text { color: #f2f0ea; font-size: 15px; line-height: 1.6; margin: 0; }
        .footer { padding: 20px 28px; background: #0e1116; font-size: 12px; color: #6b7280; border-top: 1px solid #2a2f3a; text-align: center; }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="header">
          <div class="badge">Új ajánlatkérés</div>
          <h1>${safeName} ajánlatot kért a Besztweben</h1>
        </div>
        <div class="content">
          <table class="meta-table">
            <tr>
              <td class="meta-label">Ügyfél neve:</td>
              <td class="meta-val">${safeName}</td>
            </tr>
            <tr>
              <td class="meta-label">E-mail cím:</td>
              <td class="meta-val"><a href="mailto:${safeEmail}">${safeEmail}</a></td>
            </tr>
            <tr>
              <td class="meta-label">Telefonszám:</td>
              <td class="meta-val">${phone ? `<a href="tel:${safePhone}">${safePhone}</a>` : safePhone}</td>
            </tr>
            <tr>
              <td class="meta-label">Szolgáltatás:</td>
              <td class="meta-val" style="color:#3e7bff;">${safeService}</td>
            </tr>
            <tr>
              <td class="meta-label">Időpont:</td>
              <td class="meta-val" style="color:#9aa0ac;font-weight:normal;">${dateFormatted}</td>
            </tr>
          </table>

          <div class="message-box">
            <div class="message-title">Projekt leírása / Üzenet:</div>
            <p class="message-text">${safeMessage}</p>
          </div>
        </div>
        <div class="footer">
          Beszterczey Web — beszterczey.com | Válaszolj közvetlenül erre az e-mailre a feladó eléréséhez.
        </div>
      </div>
    </body>
    </html>
  `;

  // 2. Confirmation auto-reply to the client
  const isEnglish = lang === 'en';
  const confirmSubject = isEnglish
    ? `Thank you for reaching out! — Besztweb`
    : `Köszönöm a megkeresést! — Besztweb`;

  const confirmHtml = isEnglish ? `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #0e1116; color: #f2f0ea; margin: 0; padding: 24px; }
        .card { max-width: 600px; margin: 0 auto; background-color: #14171c; border: 1px solid #2a2f3a; border-radius: 12px; overflow: hidden; }
        .header { background: linear-gradient(135deg, #1b1f27 0%, #14171c 100%); padding: 28px; border-bottom: 3px solid #3e7bff; }
        .brand { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.15em; color: #3e7bff; margin-bottom: 8px; }
        h1 { margin: 0; font-size: 22px; color: #f2f0ea; font-weight: 700; }
        .content { padding: 28px; line-height: 1.6; font-size: 15px; color: #cfd4dc; }
        .lead { font-size: 16px; color: #f2f0ea; margin-bottom: 16px; }
        .details-box { background: #1b1f27; border-left: 3px solid #3e7bff; border-radius: 6px; padding: 16px; margin: 20px 0; font-size: 14px; }
        .contact-box { background: #14171c; border: 1px solid #2a2f3a; border-radius: 8px; padding: 16px; margin-top: 24px; font-size: 14px; }
        .contact-box a { color: #3e7bff; text-decoration: none; }
        .footer { padding: 20px 28px; background: #0e1116; font-size: 12px; color: #6b7280; border-top: 1px solid #2a2f3a; text-align: center; }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="header">
          <div class="brand">Besztweb</div>
          <h1>I received your message!</h1>
        </div>
        <div class="content">
          <p class="lead">Hi ${safeName},</p>
          <p>Thank you for reaching out through my website regarding <strong>${safeService}</strong>. I've received your project details and will review them carefully.</p>
          <p>I usually respond within <strong>24 hours</strong> with an initial estimate or follow-up questions.</p>
          <div class="details-box">
            <strong>Your inquiry:</strong><br>
            <span style="color:#9aa0ac;">${safeMessage}</span>
          </div>
          <div class="contact-box">
            If anything urgent comes up, feel free to reply directly to this email or call me:<br>
            📞 <a href="tel:+36204119117">+36 20 411 9117</a> · ✉️ <a href="mailto:szia.besztweb@gmail.com">szia.besztweb@gmail.com</a>
          </div>
          <p style="margin-top:24px;margin-bottom:0;">Best regards,<br><strong>Kristóf Beszterczey</strong><br><span style="color:#9aa0ac;font-size:13px;">Beszterczey Web — bespoke web development</span></p>
        </div>
        <div class="footer">
          <a href="https://beszterczey.com" style="color:#9aa0ac;text-decoration:none;">beszterczey.com</a>
        </div>
      </div>
    </body>
    </html>
  ` : `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #0e1116; color: #f2f0ea; margin: 0; padding: 24px; }
        .card { max-width: 600px; margin: 0 auto; background-color: #14171c; border: 1px solid #2a2f3a; border-radius: 12px; overflow: hidden; }
        .header { background: linear-gradient(135deg, #1b1f27 0%, #14171c 100%); padding: 28px; border-bottom: 3px solid #3e7bff; }
        .brand { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.15em; color: #3e7bff; margin-bottom: 8px; }
        h1 { margin: 0; font-size: 22px; color: #f2f0ea; font-weight: 700; }
        .content { padding: 28px; line-height: 1.6; font-size: 15px; color: #cfd4dc; }
        .lead { font-size: 16px; color: #f2f0ea; margin-bottom: 16px; }
        .details-box { background: #1b1f27; border-left: 3px solid #3e7bff; border-radius: 6px; padding: 16px; margin: 20px 0; font-size: 14px; }
        .contact-box { background: #14171c; border: 1px solid #2a2f3a; border-radius: 8px; padding: 16px; margin-top: 24px; font-size: 14px; }
        .contact-box a { color: #3e7bff; text-decoration: none; }
        .footer { padding: 20px 28px; background: #0e1116; font-size: 12px; color: #6b7280; border-top: 1px solid #2a2f3a; text-align: center; }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="header">
          <div class="brand">Besztweb</div>
          <h1>Megkaptam az ajánlatkérésedet!</h1>
        </div>
        <div class="content">
          <p class="lead">Kedves ${safeName}!</p>
          <p>Köszönöm a megkeresésedet a <strong>${safeService}</strong> témájában! Az elküldött projektleírást és igényeket megkaptam.</p>
          <p>Általában <strong>24 órán belül</strong> átnézem a részleteket, és jelentkezem a válaszommal vagy a konkrét ajánlattal.</p>
          <div class="details-box">
            <strong>Az elküldött üzeneted:</strong><br>
            <span style="color:#9aa0ac;">${safeMessage}</span>
          </div>
          <div class="contact-box">
            Ha addig is bármilyen sürgős kérdésed merülne fel, válaszolhatsz közvetlenül erre az e-mailre, vagy elérsz telefonon is:<br>
            📞 <a href="tel:+36204119117">+36 20 411 9117</a> · ✉️ <a href="mailto:szia.besztweb@gmail.com">szia.besztweb@gmail.com</a>
          </div>
          <p style="margin-top:24px;margin-bottom:0;">Üdvözlettel,<br><strong>Beszterczey Kristóf</strong><br><span style="color:#9aa0ac;font-size:13px;">Beszterczey Web — egyedi webfejlesztés</span></p>
        </div>
        <div class="footer">
          <a href="https://beszterczey.com" style="color:#9aa0ac;text-decoration:none;">beszterczey.com</a>
        </div>
      </div>
    </body>
    </html>
  `;

  try {
    // 1. Send notification to Kristóf
    const notifyResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromAddress,
        to: [toAddress],
        reply_to: cleanEmail,
        subject: `Új ajánlatkérés: ${name} (${service || 'Általános'})`,
        html: notifyHtml
      })
    });

    if (!notifyResp.ok) {
      const errText = await notifyResp.text();
      console.error('Resend API error:', notifyResp.status, errText);
      return res.status(502).json({ ok: false, error: 'email_send_failed' });
    }

    // 2. Best-effort confirmation email to the client
    try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [cleanEmail],
          reply_to: 'szia.besztweb@gmail.com',
          subject: confirmSubject,
          html: confirmHtml
        })
      });
    } catch (confirmErr) {
      console.warn('Auto-reply confirmation failed (non-blocking):', confirmErr);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Contact handler error:', err);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
};
