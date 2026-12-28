// Titles of the windows the app opens, in the chosen language. They are the only texts of the engine that a person
// reads directly; everything else leaves it as an i18n key (src/renderer/i18n.ts).
import type { Settings } from '../shared/contract.ts';
import { BRAND } from '../shared/brand.ts';

type Language = Settings['language'];

/** The window with the official sign-in of an account. */
export function signInTitle(language: Language, account: string): string {
  return `${BRAND.productName} - ${language === 'he' ? 'כניסה לחשבון' : 'sign in'}: ${account}`;
}

/** A window in which a conversation goes on. */
export function conversationTitle(language: Language, name: string): string {
  return `${BRAND.productName} - ${language === 'he' ? 'שיחה' : 'conversation'}: ${name}`;
}
