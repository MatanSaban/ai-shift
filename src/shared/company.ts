import type { ProviderId } from './contract.ts';

/** Who gets what is moved to an account of this provider. A name, the same in every language. */
export const COMPANY: Record<ProviderId, string> = { claude: 'Anthropic', codex: 'OpenAI' };
