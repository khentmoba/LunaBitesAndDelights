(function () {
  'use strict';
  var dlg = document.querySelector('[data-note-dialog]');
  if (!dlg) return;
  var form = dlg.querySelector('[data-note-form]');
  var done = dlg.querySelector('[data-note-done]');
  var msg = dlg.querySelector('[data-note-message]');
  var contact = dlg.querySelector('[data-note-contact]');
  var hp = dlg.querySelector('[data-note-hp]');
  var count = dlg.querySelector('[data-note-count]');
  var err = dlg.querySelector('[data-note-err]');
  var send = dlg.querySelector('[data-note-send]');
  var chips = [].slice.call(dlg.querySelectorAll('[data-note-chip]'));
  var selected = 'idea';
  var sending = false;
  var idempotencyKey = '';
  var idempotencyFingerprint = '';
  var newIdempotencyKey = function () {
    // CSPRNG only, with the same `fb-` shape the server accepts: a predictable
    // Math.random() key can be pre-claimed by a third party, which then blocks
    // the victim's differing-payload note under the idempotency fingerprint.
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      var bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      var hex = '';
      for (var i = 0; i < bytes.length; i++) {
        var h = bytes[i].toString(16);
        hex += (h.length === 1 ? '0' : '') + h;
      }
      return 'fb-' + hex;
    }
    throw new Error('Secure random generation is unavailable.');
  };
  var showErr = function (t) {
    err.textContent = t;
    err.hidden = !t;
  };
  var setCat = function (c) {
    selected = c;
    chips.forEach(function (b) {
      var on = b.getAttribute('data-note-chip') === c;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
  };
  // APG radio keyboard pattern (arrows/Home/End + roving tabindex), mirroring
  // kiosk/radio-group.ts for the classic-script dialog.
  var chipsGroup = dlg.querySelector('.note-dlg__chips');
  if (chipsGroup) {
    chips.forEach(function (b, idx) {
      b.tabIndex = b.getAttribute('data-note-chip') === selected ? 0 : -1;
    });
    chipsGroup.addEventListener('keydown', function (e) {
      var cur = chips.indexOf(e.target);
      if (cur < 0 || !chips.length) return;
      var next = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (cur + 1) % chips.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (cur - 1 + chips.length) % chips.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = chips.length - 1;
      else return;
      e.preventDefault();
      setCat(chips[next].getAttribute('data-note-chip') || 'idea');
      chips[next].focus();
    });
  }
  // bfcache: a page restored after an in-flight submit can come back with the
  // send button still disabled in "Sending..." state, wedging the dialog.
  // Reset the stuck state on restore; a late-settling fetch then simply
  // completes against the fresh state.
  var resetSending = function () {
    if (!sending) return;
    sending = false;
    send.disabled = false;
    send.textContent = 'Send note';
  };
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) resetSending();
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') resetSending();
  });
  var openDlg = function () {
    form.hidden = false;
    done.hidden = true;
    showErr('');
    send.disabled = sending;
    send.textContent = sending ? 'Sending...' : 'Send note';
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
    msg.focus();
  };
  var closeDlg = function () {
    if (typeof dlg.close === 'function') {
      if (dlg.open) dlg.close();
    } else {
      dlg.removeAttribute('open');
    }
  };
  [].forEach.call(document.querySelectorAll('[data-open-note]'), function (b) {
    b.addEventListener('click', openDlg);
  });
  [].forEach.call(dlg.querySelectorAll('[data-note-close]'), function (b) {
    b.addEventListener('click', closeDlg);
  });
  dlg.addEventListener('click', function (e) {
    if (e.target === dlg) closeDlg();
  });
  chips.forEach(function (b) {
    b.addEventListener('click', function () {
      setCat(b.getAttribute('data-note-chip') || 'idea');
    });
  });
  msg.addEventListener('input', function () {
    count.textContent = msg.value.length + '/500';
    if (!err.hidden) showErr('');
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (sending) return;
    var text = msg.value.trim();
    if (text.length < 3) {
      showErr('Please write a short note (at least 3 characters).');
      msg.focus();
      return;
    }
    sending = true;
    send.disabled = true;
    send.textContent = 'Sending...';
    showErr('');
    var contactValue = contact.value.trim();
    var pageValue = dlg.getAttribute('data-page') || '/';
    var viewportValue = window.innerWidth + 'x' + window.innerHeight;
    var fingerprint = JSON.stringify([selected, text, contactValue, pageValue, '']);
    if (fingerprint !== idempotencyFingerprint) {
      idempotencyFingerprint = fingerprint;
      idempotencyKey = ''; // minted below; may throw on a CSPRNG-less WebView
    }
    if (!idempotencyKey) {
      try {
        idempotencyKey = newIdempotencyKey();
      } catch (keyErr) {
        showErr('Could not send your note right now. Please try again in a moment.');
        sending = false;
        send.disabled = false;
        send.textContent = 'Send note';
        idempotencyFingerprint = '';
        return;
      }
    }
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    // 150s: the server timeout is 120s (CODING_STANDARDS.md "client outlives
    // server") and it awaits Telegram delivery (retries up to ~31.5s worst
    // case) after saving, so any shorter client abort could fail a stored note.
    var tm = ac
      ? setTimeout(function () {
          ac.abort();
        }, 150000)
      : 0;
    fetch(dlg.getAttribute('data-endpoint'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac ? ac.signal : void 0,
      body: JSON.stringify({
        data: {
          category: selected,
          message: text,
          contact: contactValue,
          page: pageValue,
          orderNumber: '',
          viewport: viewportValue,
          website: hp.value,
          idempotencyKey: idempotencyKey,
        },
      }),
    })
      .then(function (r) {
        return r
          .json()
          .catch(function () {
            return {};
          })
          .then(function (b) {
            if (!r.ok || b.error) throw new Error((b.error && b.error.message) || 'Request failed');
            clearTimeout(tm);
            sending = false;
            send.disabled = false;
            send.textContent = 'Send note';
            msg.value = '';
            contact.value = '';
            count.textContent = '0/500';
            // Rotate the key so a later, identical note is a new submission, not a deduped retry.
            idempotencyFingerprint = '';
            idempotencyKey = '';
            form.hidden = true;
            done.hidden = false;
          });
      })
      .catch(function (ex) {
        clearTimeout(tm);
        var m = String((ex && ex.message) || '').toLowerCase();
        showErr(
          m.indexOf('too many') >= 0
            ? 'Whoa, slow down! Please wait a few minutes before sending another note.'
            : 'Could not send your note right now. Please try again in a moment.',
        );
        sending = false;
        send.disabled = false;
        send.textContent = 'Send note';
      });
  });
})();
