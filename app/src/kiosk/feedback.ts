import { FEEDBACK_CHIPS, FEEDBACK_MAX_CHARS, FEEDBACK_MIN_CHARS, type FeedbackCategory } from '../data/feedback.ts';
import { callFn } from './firebase.ts';
import { $ } from './dom.ts';
import { applyRadioTabindex, wireRadioGroup } from './radio-group.ts';

function newIdempotencyKey(): string {
  // CSPRNG only, with the same `fb-` shape the server accepts: a predictable
  // Math.random() key can be pre-claimed by a third party, which then blocks
  // the victim's differing-payload note under the idempotency fingerprint.
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return `fb-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  throw new Error('Secure random generation is unavailable.');
}

export function mountReceiptFeedback(container: HTMLElement, orderNumber: string): () => void {
  let selected: FeedbackCategory = 'idea';
  let sending = false;
  // Reused across a retry of the unchanged note so the server dedupes instead
  // of storing a duplicate when this client merely timed out first. Generated
  // lazily on first submit so mounting never throws on a CSPRNG-less WebView.
  let idempotencyKey = '';
  let idempotencyFingerprint = '';

  const chipsHtml = FEEDBACK_CHIPS.map(
    (chip) => `<button type="button" class="rc-chip${chip.id === selected ? ' is-active' : ''}" role="radio" aria-checked="${chip.id === selected ? 'true' : 'false'}" data-chip="${chip.id}"><span class="rc-chip__label">${chip.label}</span><span class="rc-chip__sub">${chip.sub}</span></button>`,
  ).join('');

  container.innerHTML = `<div class="rc-stub__closed" data-fb-closed>
  <div class="rc-stub__copy">
    <p class="rc-stub__hand">Psst—spotted a bug or naay idea?</p>
    <p class="rc-stub__sub">Pass a quick note to the Luna crew.</p>
  </div>
  <button type="button" class="rc-stub__btn" data-fb-open>Leave a note</button>
</div>
<form class="rc-stub__form" data-fb-form hidden novalidate>
  <div class="rc-stub__head">
    <div>
      <p class="rc-stub__kicker">PASS A NOTE TO LUNA</p>
      <p class="rc-stub__hand">Spotted a bug or naay idea?</p>
    </div>
    <button type="button" class="rc-stub__close" data-fb-close aria-label="Close note form">×</button>
  </div>
  <div class="rc-chips" role="radiogroup" aria-label="Note type">${chipsHtml}</div>
  <label class="rc-field">
    <span class="rc-field__label">Your note</span>
    <textarea class="rc-field__input rc-field__area" name="message" rows="3" maxlength="${FEEDBACK_MAX_CHARS}" placeholder="Tell us what happened or what you'd love to see..." required data-fb-msg></textarea>
    <span class="rc-field__count" data-fb-count>0/${FEEDBACK_MAX_CHARS}</span>
  </label>
  <label class="rc-field">
    <span class="rc-field__label">Name or FB/number <em>(optional)</em></span>
    <input class="rc-field__input" type="text" name="contact" maxlength="120" autocomplete="name" placeholder="Only if you want us to reply" data-fb-contact />
  </label>
  <div class="rc-hp" aria-hidden="true">
    <label>Website<input type="text" name="website" tabindex="-1" autocomplete="off" data-fb-hp /></label>
  </div>
  <p class="rc-stub__err" role="alert" data-fb-err hidden></p>
  <div class="rc-stub__actions">
    <button type="submit" class="rc-stub__send" data-fb-send>SEND NOTE</button>
    <button type="button" class="rc-stub__cancel" data-fb-close>Maybe later</button>
  </div>
</form>
<div class="rc-stub__done" data-fb-done hidden>
  <p class="rc-stub__hand">Salamat!</p>
  <p class="rc-stub__sub">Note tucked into our order pad. Thanks for helping Luna get better.</p>
</div>`;

  const closedEl = $('[data-fb-closed]', container);
  const formEl = $<HTMLFormElement>('[data-fb-form]', container);
  const doneEl = $('[data-fb-done]', container);
  const msgEl = $<HTMLTextAreaElement>('[data-fb-msg]', container);
  const contactEl = $<HTMLInputElement>('[data-fb-contact]', container);
  const hpEl = $<HTMLInputElement>('[data-fb-hp]', container);
  const countEl = $('[data-fb-count]', container);
  const errEl = $('[data-fb-err]', container);
  const sendBtn = $<HTMLButtonElement>('[data-fb-send]', container);

  const showErr = (msg: string) => {
    errEl.textContent = msg;
    errEl.hidden = !msg;
  };

  // bfcache: a page restored after an in-flight submit can come back with the
  // button still disabled in "SENDING..." state and the closure flag set, which
  // wedges the form permanently (receipt.astro already re-arms its other
  // lifecycles the same way). Reset on restore; a late-settling promise then
  // simply completes against the fresh state.
  const resetSending = () => {
    if (!sending) return;
    sending = false;
    sendBtn.disabled = false;
    sendBtn.textContent = 'SEND NOTE';
  };
  const onPageShow = (ev: PageTransitionEvent) => {
    if (ev.persisted) resetSending();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') resetSending();
  };
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisibilityChange);

  $('[data-fb-open]', container).addEventListener('click', () => {
    closedEl.hidden = true;
    formEl.hidden = false;
    showErr('');
    msgEl.focus();
  });

  container.querySelectorAll('[data-fb-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      formEl.hidden = true;
      closedEl.hidden = false;
      showErr('');
    });
  });

  const selectChip = (id: FeedbackCategory) => {
    selected = id;
    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-chip]'));
    chips.forEach((other) => {
      const active = other.dataset.chip === selected;
      other.classList.toggle('is-active', active);
      other.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    applyRadioTabindex(chips, Math.max(0, chips.findIndex((c) => c.dataset.chip === selected)));
  };
  container.querySelectorAll<HTMLButtonElement>('[data-chip]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const id = chip.dataset.chip as FeedbackCategory | undefined;
      if (!id) return;
      selectChip(id);
    });
  });
  selectChip(selected);
  const chipsGroup = container.querySelector<HTMLElement>('.rc-chips');
  if (chipsGroup) {
    wireRadioGroup(chipsGroup, {
      itemSelector: '[data-chip]',
      checkedIndex: () => Math.max(0, FEEDBACK_CHIPS.findIndex((c) => c.id === selected)),
      select: (idx) => {
        const chip = FEEDBACK_CHIPS[idx];
        if (chip) selectChip(chip.id);
      },
    });
  }

  msgEl.addEventListener('input', () => {
    countEl.textContent = `${msgEl.value.length}/${FEEDBACK_MAX_CHARS}`;
    if (!errEl.hidden) showErr('');
  });

  formEl.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (sending) return;
    const message = msgEl.value.trim();
    if (message.length < FEEDBACK_MIN_CHARS) {
      showErr('Please write a short note (at least 3 characters).');
      msgEl.focus();
      return;
    }

    sending = true;
    sendBtn.disabled = true;
    sendBtn.textContent = 'SENDING...';
    showErr('');

    void (async () => {
      try {
        const contact = contactEl.value.trim();
        const fingerprint = JSON.stringify([selected, message, contact, '/kiosk/receipt', orderNumber]);
        if (fingerprint !== idempotencyFingerprint) {
          idempotencyFingerprint = fingerprint;
          idempotencyKey = ''; // minted below; may throw on a CSPRNG-less WebView
        }
        if (!idempotencyKey) idempotencyKey = newIdempotencyKey();
        // 150s: the server timeout is 120s, so the client outlives it (the
        // staff-caller convention); it also awaits Telegram delivery
        // (retries up to ~31.5s worst case) after saving, so any shorter
        // client deadline could report failure for a note that was stored.
        await callFn('submitFeedback', {
          category: selected,
          message,
          contact,
          page: '/kiosk/receipt',
          orderNumber,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
          website: hpEl.value,
          idempotencyKey,
        }, 150);
        formEl.hidden = true;
        doneEl.hidden = false;
        // Clear the key so a later, identical note is a new submission, not a
        // deduped retry (minted lazily on the next submit).
        idempotencyFingerprint = '';
        idempotencyKey = '';
        // L4: reset the sending state on success too (mirrors the catch branch
        // and the storefront twin), so a bfcache restore can't wedge a disabled
        // "SENDING..." button.
        sending = false;
        sendBtn.disabled = false;
        sendBtn.textContent = 'SEND NOTE';
      } catch (err: unknown) {
        const msg = (err as { message?: string })?.message || '';
        showErr(
          msg.toLowerCase().includes('too many')
            ? 'Whoa, slow down! Please wait a few minutes before sending another note.'
            : 'Could not send your note right now. Please try again in a moment.',
        );
        sending = false;
        sendBtn.disabled = false;
        sendBtn.textContent = 'SEND NOTE';
      }
    })();
  });

  return () => {
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
