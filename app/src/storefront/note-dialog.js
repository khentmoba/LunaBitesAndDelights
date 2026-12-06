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
    });
  };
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
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    var tm = ac
      ? setTimeout(function () {
          ac.abort();
        }, 15000)
      : 0;
    fetch(dlg.getAttribute('data-endpoint'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac ? ac.signal : void 0,
      body: JSON.stringify({
        data: {
          category: selected,
          message: text,
          contact: contact.value.trim(),
          page: dlg.getAttribute('data-page') || '/',
          orderNumber: '',
          viewport: window.innerWidth + 'x' + window.innerHeight,
          website: hp.value,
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
