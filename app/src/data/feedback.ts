export type FeedbackCategory = 'bug' | 'idea' | 'menu';

export interface FeedbackChip {
  id: FeedbackCategory;
  label: string;
  sub: string;
}

export const FEEDBACK_CHIPS: readonly FeedbackChip[] = [
  { id: 'bug', label: 'Something broke', sub: 'May na-glitch' },
  { id: 'idea', label: 'Idea / tweak', sub: 'Mas nindot kung...' },
  { id: 'menu', label: 'Menu wish', sub: 'Unta naay...' },
];

export const FEEDBACK_MAX_CHARS = 500;
export const FEEDBACK_MIN_CHARS = 3;

export function feedbackEndpoint(): string {
  const emulators = import.meta.env?.PUBLIC_FIREBASE_EMULATORS === '1';
  return emulators
    ? `http://127.0.0.1:${Number(import.meta.env?.LUNA_EMULATOR_FUNCTIONS_PORT ?? 5001)}/demo-lunaexpress/us-central1/submitFeedback`
    : 'https://us-central1-lunaexpress.cloudfunctions.net/submitFeedback';
}
