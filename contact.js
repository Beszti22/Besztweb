// contact.js — Handles Besztweb's quick quote request form submission
// Includes Cloudflare Turnstile (auto-loaded when TURNSTILE_SITE_KEY is configured in Vercel)
// plus client-side anti-spam signals (time-trap, interaction check, JS token).
(function () {
  var form = document.getElementById('quote-form');
  var statusEl = document.getElementById('quote-status');
  var submitBtn = document.getElementById('quoteSubmitBtn');
  var turnstileContainer = document.getElementById('turnstile-widget');
  if (!form || !statusEl || !submitBtn) return;

  var formLoadedAt = Date.now();
  var hasInteracted = false;
  var turnstileEnabled = false;
  var turnstileWidgetId = null;
  var turnstileToken = '';

  function markInteracted() {
    hasInteracted = true;
  }
  form.addEventListener('focusin', markInteracted, { once: true });
  form.addEventListener('pointerdown', markInteracted, { once: true });
  form.addEventListener('keydown', markInteracted, { once: true });

  // Dynamically load Cloudflare Turnstile if TURNSTILE_SITE_KEY is set on the server
  if (turnstileContainer) {
    fetch('/api/contact', { method: 'GET' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (cfg) {
        var siteKey = cfg && cfg.turnstileSiteKey ? String(cfg.turnstileSiteKey).trim() : '';
        if (!siteKey) return;
        turnstileEnabled = true;

        function renderWidget() {
          if (!window.turnstile || turnstileWidgetId !== null) return;
          turnstileWidgetId = window.turnstile.render(turnstileContainer, {
            sitekey: siteKey,
            theme: 'dark',
            appearance: 'interaction-only',
            callback: function (token) {
              turnstileToken = token || '';
            },
            'expired-callback': function () {
              turnstileToken = '';
            },
            'error-callback': function () {
              turnstileToken = '';
            }
          });
        }

        if (window.turnstile) {
          renderWidget();
        } else {
          window.__onTurnstileLoad = renderWidget;
          var s = document.createElement('script');
          s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__onTurnstileLoad';
          s.async = true;
          s.defer = true;
          document.head.appendChild(s);
        }
      })
      .catch(function () { /* Turnstile optional until configured */ });
  }

  function isValidEmail(val) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val || '').trim());
  }

  // Deterministic lightweight JS challenge token verified on the server
  function computeToken(ts, email) {
    var raw = String(ts) + '|bw26|' + String(email || '').trim().toLowerCase();
    var h = 2166136261;
    for (var i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function getDict() {
    if (typeof window.getDict === 'function') {
      return window.getDict();
    }
    var lang = document.documentElement.lang || 'hu';
    return lang === 'en'
      ? {
          formSubmitting: 'Sending...',
          formSuccess: 'Thank you for your inquiry! I\'ll get back to you shortly.',
          formError: 'Failed to send message. Please write directly to szia.besztweb@gmail.com!',
          formValidationError: 'Please fill out the required fields and verify your email address!',
          formRateLimitError: 'Too many requests. Please wait a few minutes and try again.',
          formTurnstileError: 'Security check is still running or failed. Please wait a moment and try again.'
        }
      : {
          formSubmitting: 'Küldés folyamatban...',
          formSuccess: 'Köszönöm az ajánlatkérést! Hamarosan válaszolok az e-mailedre.',
          formError: 'Nem sikerült elküldeni az üzenetet. Kérlek írj közvetlenül a szia.besztweb@gmail.com címre!',
          formValidationError: 'Kérlek töltsd ki a kötelező mezőket és ellenőrizd az e-mail címet!',
          formRateLimitError: 'Túl sok próbálkozás rövid időn belül. Kérlek várj pár percet, majd próbáld újra!',
          formTurnstileError: 'A biztonsági ellenőrzés még folyamatban van vagy sikertelen. Kérlek várj egy pillanatot és próbáld újra!'
        };
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var dict = getDict();

    var nameInput = document.getElementById('quote-name');
    var emailInput = document.getElementById('quote-email');
    var phoneInput = document.getElementById('quote-phone');
    var messageInput = document.getElementById('quote-message');
    var hpInput = form.querySelector('[name="website"]');

    var name = (nameInput ? nameInput.value : '').trim();
    var email = (emailInput ? emailInput.value : '').trim();
    var phone = (phoneInput ? phoneInput.value : '').trim();
    var message = (messageInput ? messageInput.value : '').trim();
    var website = hpInput ? hpInput.value : '';

    var serviceEl = form.querySelector('input[name="service"]:checked');
    var service = serviceEl ? serviceEl.value : 'Új weboldal';
    var activeLang = document.documentElement.lang || 'hu';

    // Reset validation visual cues
    if (nameInput) nameInput.removeAttribute('aria-invalid');
    if (emailInput) emailInput.removeAttribute('aria-invalid');
    if (messageInput) messageInput.removeAttribute('aria-invalid');

    var hasError = false;
    if (!name) {
      if (nameInput) nameInput.setAttribute('aria-invalid', 'true');
      hasError = true;
    }
    if (!email || !isValidEmail(email)) {
      if (emailInput) emailInput.setAttribute('aria-invalid', 'true');
      hasError = true;
    }
    if (!message) {
      if (messageInput) messageInput.setAttribute('aria-invalid', 'true');
      hasError = true;
    }

    if (hasError) {
      statusEl.setAttribute('data-state', 'error');
      statusEl.textContent = dict.formValidationError;
      return;
    }

    var currentTurnstileToken = turnstileToken;
    if (turnstileEnabled && !currentTurnstileToken && window.turnstile && turnstileWidgetId !== null) {
      try {
        currentTurnstileToken = window.turnstile.getResponse(turnstileWidgetId) || '';
      } catch (err) {}
    }
    if (turnstileEnabled && !currentTurnstileToken) {
      statusEl.setAttribute('data-state', 'error');
      statusEl.textContent = dict.formTurnstileError || (activeLang === 'en'
        ? 'Security check is still running or failed. Please wait a moment and try again.'
        : 'A biztonsági ellenőrzés még folyamatban van vagy sikertelen. Kérlek várj egy pillanatot és próbáld újra!');
      return;
    }

    // Pending state
    submitBtn.disabled = true;
    var btnTextEl = submitBtn.querySelector('.btn-text');
    var originalBtnText = btnTextEl ? btnTextEl.textContent : submitBtn.textContent;
    if (btnTextEl) {
      btnTextEl.textContent = dict.formSubmitting;
    }
    statusEl.removeAttribute('data-state');
    statusEl.textContent = '';

    try {
      var res = await fetch('/api/contact', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: name,
          email: email,
          phone: phone,
          service: service,
          message: message,
          website: website,
          lang: activeLang,
          _ts: formLoadedAt,
          _tk: computeToken(formLoadedAt, email),
          _hi: hasInteracted ? 1 : 0,
          cfTurnstileToken: currentTurnstileToken
        })
      });

      var data = {};
      try { data = await res.json(); } catch (err) {}

      if (res.status === 429) {
        statusEl.setAttribute('data-state', 'error');
        statusEl.textContent = dict.formRateLimitError || (activeLang === 'en'
          ? 'Too many requests. Please wait a few minutes and try again.'
          : 'Túl sok próbálkozás rövid időn belül. Kérlek várj pár percet, majd próbáld újra!');
        return;
      }

      if (res.status === 403 && data.error === 'turnstile_failed') {
        statusEl.setAttribute('data-state', 'error');
        statusEl.textContent = dict.formTurnstileError || (activeLang === 'en'
          ? 'Security verification failed. Please try again.'
          : 'A biztonsági ellenőrzés sikertelen. Kérlek próbáld újra!');
        if (window.turnstile && turnstileWidgetId !== null) {
          turnstileToken = '';
          window.turnstile.reset(turnstileWidgetId);
        }
        return;
      }

      if (!res.ok || data.ok === false) {
        throw new Error(data.error || 'Request failed');
      }

      // Success
      statusEl.setAttribute('data-state', 'success');
      statusEl.textContent = dict.formSuccess;
      form.reset();
      formLoadedAt = Date.now();
      if (window.turnstile && turnstileWidgetId !== null) {
        turnstileToken = '';
        window.turnstile.reset(turnstileWidgetId);
      }

      // Reset checked radio to first option
      var firstRadio = form.querySelector('input[name="service"]');
      if (firstRadio) firstRadio.checked = true;
    } catch (err) {
      console.error('Submission error:', err);
      statusEl.setAttribute('data-state', 'error');
      statusEl.textContent = dict.formError;
    } finally {
      submitBtn.disabled = false;
      if (btnTextEl) {
        btnTextEl.textContent = originalBtnText;
      }
    }
  });
})();
