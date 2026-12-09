// The fee sheet staff use in both places a fee can be added: the kitchen
// board's order card and the POS walk-in checkout. It edits a working copy of
// the fee list and hands it back; saving is the caller's job.
import { esc, icon } from './dom.ts';
import {
  FEE_PRESETS,
  MAX_FEE_LABEL,
  MAX_FEE_LINES,
  cleanFeeLabel,
  feeRejection,
  feesTotal,
  parseFeeAmount,
  peso,
  sanitizeFeeAmountInput,
  type OrderFee,
} from './fees.ts';

export interface FeeSheetOptions {
  fees: readonly OrderFee[];
  /** The order's item total, so the sheet can show what the customer will owe. */
  baseTotal: number;
  /** Order number and customer, printed under the title. */
  subtitle?: string;
  /** Verb on the primary button. */
  saveLabel?: string;
}

const rowHtml = (fee: OrderFee, i: number): string => `<li class="feesheet__row">
  <span class="feesheet__rowname">${esc(fee.label)}</span>
  <span class="feesheet__rowamt">${esc(peso(fee.amount))}</span>
  <button type="button" class="feesheet__drop" data-remove="${i}" aria-label="Remove ${esc(fee.label)}">${icon('close')}</button>
</li>`;

/** The one sheet currently open, if any. A double-tap must not stack two dialogs. */
let activeFeeSheet: Promise<OrderFee[] | null> | null = null;
/** Settles the open sheet with null; staff teardown calls this so a sheet never outlives its screen. */
let activeFeeSheetClose: (() => void) | null = null;

/** Closes the open fee sheet (if any), resolving its promise with null. Safe to call repeatedly. */
export function closeFeeSheet(): void {
  activeFeeSheetClose?.();
}

/**
 * Opens the fee sheet and resolves with the edited list, or null when staff
 * back out. Nothing is persisted here. While a sheet is open, further calls
 * return the same promise instead of opening a second dialog whose save
 * would silently win over the first.
 */
export function openFeeSheet(opts: FeeSheetOptions): Promise<OrderFee[] | null> {
  if (activeFeeSheet) return activeFeeSheet;
  const working: OrderFee[] = opts.fees.map((f) => ({ ...f }));

  const dialog = document.createElement('dialog');
  dialog.className = 'feesheet';
  dialog.setAttribute('aria-labelledby', 'feesheet-title');
  dialog.innerHTML = `<form class="feesheet__in" data-form novalidate>
  <header class="feesheet__head">
    <h2 class="feesheet__title" id="feesheet-title">${icon('payments_rounded')}<span>ORDER FEES</span></h2>
    ${opts.subtitle ? `<p class="feesheet__sub">${esc(opts.subtitle)}</p>` : ''}
  </header>
  <div class="feesheet__body">
    <div class="feesheet__list" data-list></div>
    <div class="feesheet__fields">
      <label class="feesheet__field feesheet__field--name">
        <span class="feesheet__flabel">FEE NAME</span>
        <input class="feesheet__input" name="label" type="text" maxlength="${MAX_FEE_LABEL}" placeholder="e.g. Lunch box" autocomplete="off" enterkeyhint="next" aria-describedby="feesheet-error">
      </label>
      <label class="feesheet__field feesheet__field--amount">
        <span class="feesheet__flabel">AMOUNT</span>
        <span class="feesheet__amount"><span class="feesheet__peso" aria-hidden="true">₱</span><input class="feesheet__input" name="amount" type="text" inputmode="numeric" maxlength="9" placeholder="0" autocomplete="off" enterkeyhint="done" aria-describedby="feesheet-error"></span>
      </label>
    </div>
    <div class="feesheet__chips" data-chips role="group" aria-label="Common fees">${FEE_PRESETS.map((p) => `<button type="button" class="feesheet__chip" data-preset="${esc(p)}">${esc(p)}</button>`).join('')}</div>
    <button type="button" class="feesheet__add" data-add>${icon('add_rounded')}<span>ADD ANOTHER FEE</span></button>
    <p class="feesheet__error" id="feesheet-error" data-error hidden></p>
    <p class="feesheet__total"><span class="feesheet__totallabel">ORDER TOTAL</span><span class="feesheet__totalamt" data-total></span></p>
  </div>
  <footer class="feesheet__actions">
    <button type="button" class="feesheet__cancel" data-cancel>CANCEL</button>
    <button type="submit" class="feesheet__save" data-save>${esc(opts.saveLabel ?? 'SAVE FEES')}</button>
  </footer>
</form>`;

  document.body.append(dialog);
  const form = dialog.querySelector<HTMLFormElement>('[data-form]')!;
  const labelInput = form.elements.namedItem('label') as HTMLInputElement;
  const amountInput = form.elements.namedItem('amount') as HTMLInputElement;
  const listEl = dialog.querySelector<HTMLElement>('[data-list]')!;
  const errorEl = dialog.querySelector<HTMLElement>('[data-error]')!;
  const totalEl = dialog.querySelector<HTMLElement>('[data-total]')!;
  const addBtn = dialog.querySelector<HTMLButtonElement>('[data-add]')!;

  const pendingFee = (): { fee: OrderFee | null; error: string | null } => {
    const label = cleanFeeLabel(labelInput.value);
    const rawAmount = amountInput.value.trim();
    if (!label && !rawAmount) return { fee: null, error: null };
    const amount = parseFeeAmount(rawAmount);
    const error = feeRejection(label, amount, working);
    return error ? { fee: null, error } : { fee: { label, amount: amount! }, error: null };
  };

  function paint() {
    listEl.innerHTML = working.length
      ? `<ul class="feesheet__rows">${working.map(rowHtml).join('')}</ul>`
      : '<p class="feesheet__empty">No fees on this order yet.</p>';
    paintTotal();
    addBtn.disabled = working.length >= MAX_FEE_LINES;
  }

  /** The typed line counts toward the preview, because SAVE keeps it. */
  function paintTotal() {
    const { fee } = pendingFee();
    totalEl.textContent = peso(opts.baseTotal + feesTotal(working) + (fee ? fee.amount : 0));
  }

  function showError(message: string | null) {
    errorEl.hidden = !message;
    errorEl.textContent = message ?? '';
  }

  function commitPending(): boolean {
    const { fee, error } = pendingFee();
    if (error) {
      showError(error);
      return false;
    }
    if (fee) working.push(fee);
    return true;
  }

  let settle: (value: OrderFee[] | null) => void = () => {};
  const answered = new Promise<OrderFee[] | null>((r) => {
    settle = r;
  });
  activeFeeSheet = answered;
  void answered.then(() => {
    if (activeFeeSheet === answered) activeFeeSheet = null;
  });

  const finish = (result: OrderFee[] | null) => {
    if (activeFeeSheetClose === closeSelf) activeFeeSheetClose = null;
    settle(result);
    if (dialog.open) dialog.close();
    else dialog.remove();
  };
  const closeSelf = () => finish(null);
  activeFeeSheetClose = closeSelf;

  dialog.addEventListener('close', () => {
    dialog.remove();
    settle(null);
  });

  listEl.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-remove]');
    if (!btn) return;
    working.splice(Number(btn.dataset.remove), 1);
    showError(null);
    paint();
  });

  dialog.querySelector('[data-chips]')!.addEventListener('click', (e) => {
    const chip = (e.target as Element).closest<HTMLElement>('[data-preset]');
    if (!chip) return;
    labelInput.value = chip.dataset.preset ?? '';
    showError(null);
    amountInput.focus();
  });

  addBtn.addEventListener('click', () => {
    if (!commitPending()) return;
    labelInput.value = '';
    amountInput.value = '';
    showError(null);
    paint();
    labelInput.focus();
  });

  amountInput.addEventListener('input', () => {
    const cleaned = sanitizeFeeAmountInput(amountInput.value);
    if (cleaned !== amountInput.value) amountInput.value = cleaned;
    showError(null);
    paintTotal();
  });

  labelInput.addEventListener('input', () => {
    showError(null);
    paintTotal();
  });

  dialog.querySelector('[data-cancel]')!.addEventListener('click', () => finish(null));

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // A typed but un-added line still counts: staff expect SAVE to keep it.
    if (!commitPending()) return;
    finish(working);
  });

  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    finish(null);
  });

  paint();
  try {
    dialog.showModal();
  } catch {
    // Already modal elsewhere (or a nested frame): unwind the singleton so
    // the next openFeeSheet() call starts fresh instead of returning a
    // promise that never settles.
    finish(null);
    return answered;
  }
  labelInput.focus();
  return answered;
}
