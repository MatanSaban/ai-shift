// Passwords, tokens and keys in the text of a brief. What a user or an agent typed on a command line ends up in a
// brief, lies on the disk for days and may go to another company, so everything that looks like a secret is
// replaced before a brief is written. A word too many does no harm (the transcript still has it), a secret too few
// does. Three ways to find one:
//   1. by its place: a header, the password part of a link, a command that takes one, a value whose NAME says what it
//      is (shell, .env, JSON, also JSON inside a string, PowerShell, command-line switches, "the password is ...", a
//      label and the value on a line of its own below it).
//      Where a name and a value only stand near each other (a table, two fields, a sentence), or where the name says
//      less (RESEND_KEY, but also PRIMARY_KEY), the value has to look like a secret as well;
//   2. by its shape: private keys, signed web tokens and the prefixes the well-known services give their keys;
//   3. by its look: a long run that mixes capitals, small letters and digits the way only random text does.
// Ids that a brief needs stay: UUIDs, git hashes, paths, names in code.
// Linear on purpose: names are found with one simple pattern, and whatever looks for the value of a name looks only a
// bounded way ahead. A pattern without a bound costs minutes on a long text that repeats one word, and so does one that
// can read the same text in two ways inside a repetition: there every further piece doubles the time.

export const MASK = '[masked]';

/** A value that is a reference, a type, a call or an empty word, not a secret. (A call closes its bracket: `Kq9(mZ4!x` is a password.) */
const HARMLESS = /^(?:|\$[\w{(:].*|%\w+%|\{\{.*|<[^<>]*>|\*+|\.{3}|\[masked\]?|true|false|null|none|nil|undefined|string|number|boolean|any|void|unknown|required|optional|yes|no|on|off|(?:await|new|async|function|typeof|return)|(?:process\.env|import\.meta|os\.environ|env)\b.*|[A-Za-z_$][\w$.]*\(.*\)(?!\w).*)$/is;
/** `response.data.token`, `config.apiKey`: code that names the secret, not the secret. */
const isReference = (v: string): boolean => /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.test(v) && !!kindOf(v.split('.').pop()!);

const WHOLE = /password|passwd|passphrase|passcode|secret|token(?!iz)|apikey|accesskey|privatekey|signingkey|encryptionkey|sessionkey|authkey|masterkey|accountkey|sharedkey|servicekey|licensekey|deploykey|clientkey|credential|connectionstring|connstring|connstr|cookie|authorization/;
const WORD = /^(?:pass|pwd|jwt|bearer|otp|storepass|keypass|passin|passout)$/;
/** With one of these at its end the name is about the secret and does not hold it: token_count, --password-stdin. */
const ABOUT = /^(?:count|counts|type|types|url|uri|path|paths|file|files|dir|folder|length|size|limit|limits|used|usage|budget|expiry|expires|expiration|ttl|field|input|label|placeholder|hint|policy|strength|manager|helper|provider|store|storage|generator|validator|reset|page|form|stdin|env|method|name|names|error|errors|required|exists|valid|invalid|format|regex|pattern|schema|consent|banner|jar|parser|options|config|settings)$/;

const wordsOf = (name: string): string[] => (
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));

/** Does the name of a variable, a field or a switch say that its value is secret? */
export function isSecretName(name: string): boolean {
  const words = wordsOf(name);
  if (!words.length || (words.length > 1 && ABOUT.test(words[words.length - 1]))) return false;
  return WHOLE.test(words.join('')) || words.some((w) => WORD.test(w));
}

/** `sure` = the name of a secret. The others only may be one: PRIMARY_KEY, LED_PIN, `pw` as the short name of a library, `pass: 825` of a test run. */
type Kind = 'sure' | 'key' | 'pw' | 'pin';
function kindOf(name: string): Kind | null {
  const words = wordsOf(name);
  if (words.length === 1 && words[0] === 'pass') return 'pw';
  if (HEBREW.test(name) || isSecretName(name)) return 'sure';
  const last = words[words.length - 1];
  if (last === 'key') return words.length > 1 ? 'key' : null;
  return last === 'pw' || last === 'psk' ? 'pw' : last === 'pin' ? 'pin' : null;
}

/** Names whose value is a secret only in the query of a link. */
const QUERY_NAME = /^(?:key|code|sig|signature|auth|sid|session|sessionid|ticket|oobcode|invite|hmac|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential))$/i;

const KNOWN = new RegExp(
  [
    'sk-[A-Za-z0-9_-]{12,}', // Anthropic, OpenAI and many others
    '(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9+/=]{12,}', // Stripe
    'gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|gl[a-z]{2,6}-[A-Za-z0-9_-]{16,}',
    'xox[a-z]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}',
    '(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{12,}', // AWS
    'AIza[A-Za-z0-9_-]{20,}|ya29\\.[A-Za-z0-9_-]{10,}|GOCSPX-[A-Za-z0-9_-]{10,}|1//0[A-Za-z0-9_-]{16,}', // Google
    '(?:npm|hf|gsk|r8|figd|lin_api|sbp|ntn|vcp|fo1|EAA)_?[A-Za-z0-9_-]{24,}|pypi-[A-Za-z0-9_-]{16,}|do[opr]_v1_[a-f0-9]{16,}',
    'sb_secret_[A-Za-z0-9_-]{16,}|dckr_[a-z]{3}_[A-Za-z0-9_-]{16,}|re_[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}', // Supabase, Docker, Resend
    'shp(?:at|ca|pa|ss)_[A-Fa-f0-9]{16,}|dapi[a-f0-9]{24,}|tskey-[A-Za-z0-9-]{10,}|xai-[A-Za-z0-9]{20,}|pplx-[A-Za-z0-9]{20,}|ATATT[A-Za-z0-9_=-]{20,}',
    'SG\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}|AGE-SECRET-KEY-1[A-Z0-9]{20,}|[0-9]{8,10}:[A-Za-z0-9_-]{35}', // SendGrid, age, Telegram
    'eyJ[A-Za-z0-9_-]{6,2000}(?:\\.[A-Za-z0-9_-]+){1,4}', // JSON web token
  ].map((p) => `(?<![A-Za-z0-9])(?:${p})`).join('|'),
  'g',
);

/** Random text changes between capitals, small letters and digits at almost every step; names and words do not. */
function looksRandom(run: string): boolean {
  return run.split(/[^A-Za-z0-9]+/).some((s) => {
    if (s.length < 16 || !/[a-z]/.test(s) || !/[A-Z]/.test(s) || (s.match(/\d/g)?.length ?? 0) < 2) return false;
    let turns = 0;
    const kind = (c: string): number => (c <= '9' ? 0 : c <= 'Z' ? 1 : 2);
    for (let i = 1; i < s.length; i++) if (kind(s[i]) !== kind(s[i - 1])) turns++;
    return turns / (s.length - 1) >= 0.42;
  });
}

/** A word that can be a password: more than a plain word. */
const isOdd = (v: string): boolean => /\d|[^\p{L}\p{N}]|\p{Ll}\p{Lu}/u.test(v);
/** Signs that passwords have and names do not. */
const STRONG = /[!@#$%^&*+=?~]/;

/** A secret that a person thinks up or types in: it may be short, or only digits. Tokens and keys are made by a machine. */
const CHOSEN = /pass|pwd|pw$|psk$|otp|secret|pin$|code$|סיסמ|ססמ|קוד/i;
const FILE = /\.(?:env(?:\.[\w-]+)?|[cm]?[jt]sx?|json[c5l]?|mdx?|txt|ya?ml|toml|ini|cfg|conf|xml|html?|s?css|py|rb|go|rs|java|kt|cs|php|sh|ps1|cmd|bat|sql|log|csv|pem|crt|pfx|png|jpe?g|svg|gif|webp|pdf|docx?|xlsx?|zip|lock|vue|svelte|prisma|exe|dll)(?::\d[\d:,–-]*)?$/i;
/** What stands near such a name and is no secret: numbers with a unit, ranges, versions, dates, tickets, types, links, paths, switches, code, "-". */
const OTHER = new RegExp(
  `^(?:${[
    '[~<>=$€₪+#-]{0,3}\\d[\\d.,:]*\\s?(?:[%+xkKmMbBgGtTsShHdD]|[kKmMgGtT]i?[bB]|ms|secs?|mins?|hrs?|hours?|days?|chars?|px|r?em|tokens?|st|nd|rd|th)?',
    '\\d{1,3}\\s?[-–]\\s?\\d{1,4}|\\d{4}-\\d\\d-\\d\\d(?:T[\\d:.Z+-]*)?|\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}|[v^~]{0,2}\\d+(?:\\.(?:\\d+|x|\\*)){1,3}(?:[-+][\\w.]+)?',
    '[A-Z]{2,10}-\\d{1,6}|[A-Za-z]\\w*(?:\\(\\d*(?:,\\s?\\d+)?\\)|(?:\\[\\])+|<[^<>]{0,60}>)\\??',
    '[A-Za-z][A-Za-z0-9+.-]{1,12}://.*|(?:\\.{0,2}|~|[A-Za-z]:)[\\\\/].*|--?[A-Za-z][\\w-]*(?:=.*)?|[({[&].*|.*=>.*|@[A-Za-z]+|0x[0-9a-fA-F]{1,8}|\\W+|[xX?]+|n/a',
  ].join('|')})$`, 's');
const METHOD = /^(?:jwt|sha-?\d{1,3}(?:[-_/]\d{3})?|md5|[hrep]s\d{3}|aes[-_]?\d{3}(?:[-_]\w+)*|base(?:32|58|64)(?:url)?|utf-?(?:8|16|32)|oauth-?2?(?:\.0)?|argon2(?:id|i|d)?|bcrypt(?:js)?|scrypt|pbkdf2|saml-?2?(?:\.0)?|ed25519|p-?256|x\.?509|pkcs#?\d{1,2}|2fa|k8s|http\/?\d)$/i;
/** How much of a value is neither a word nor a short number: nothing of users/2024/list or claude-opus-5-6, little of model.layers2.weight, all of 3f9a1c7e5b2d. */
function strange(v: string): number {
  const parts = v.split(/[^A-Za-z0-9]+/);
  const all = parts.join('').length;
  return all ? parts.filter((w) => !/^(?:[A-Za-z]*|\d{1,4}|[vV]\d{1,3})$/.test(w) && !METHOD.test(w)).join('').length / all : 0;
}
/** A name in code: letters only, a path or parts with a dot between them, a call. */
const isCode = (v: string): boolean => /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$]+)+$|^[A-Za-z_.@-]+(?:[\\/][A-Za-z_.@-]+)+$|^[\w$.]+(?:\[|\((?:.*\)(?!\w)|$))/s.test(v);
const CALL = /([A-Za-z_$][\w$.]*)\(/y;
const STRINGS = /\\["'`\\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;
/**
 * Does a call begin at `i`? A value without quotes ends at its first blank or quote, a call goes on behind it:
 * `jwt.sign({ id }, KEY)`. It closes its bracket on its line, or the line shows that it goes on below. When its name looks
 * like a part of a password, "(password: Kq9(mZ4!x)", the brackets that `head` opens in front of it have to close too.
 */
function isCall(s: string, i: number, head: string): boolean {
  CALL.lastIndex = i;
  const name = CALL.exec(s)?.[1];
  if (!name) return false;
  const line = s.slice(CALL.lastIndex, CALL.lastIndex + 1000).split(/[\r\n]/, 1)[0].replace(STRINGS, ' ').split(/\\[rn]/, 1)[0];
  const odd = strange(name) > 0;
  const outside = odd ? Math.max(0, head.split('(').length - head.split(')').length) : 0;
  let depth = outside + 1;
  for (let j = 0; j < line.length; j++) {
    if (QUOTES.includes(line[j])) return false; // the end of the text in quotes that holds all of it
    if (line[j] === '(') depth++;
    if (line[j] !== ')') continue;
    if (--depth === outside && /\w/.test(line[j + 1] ?? '')) return false;
    if (!depth) return true;
  }
  return !odd && /(?:^|[([{,|&\\])\s*$/.test(line);
}

/** Does a value that only stands near such a name look like the secret? */
function looksSecret(v: string, name: string, kind: Kind): boolean {
  if (kind === 'pin') return /^\d{4,12}$/.test(v);
  if (HARMLESS.test(v) || METHOD.test(v) || FILE.test(v) || isCode(v)) return false;
  if (/\s/.test(v)) return v.length < 200 && v.split(/\s+/).some((w) => /\d/.test(w) && /[A-Za-z]/.test(w) && w.length > 5 && strange(w) > 0 && !/^[\w$.]+[[(]/.test(w) && looksSecret(w, name, kind)); // a phrase
  const mixed = /\d/.test(v) && /[A-Za-z]/.test(v);
  if (/^pass$/i.test(name)) return v.length > 5 && /[A-Za-z]/.test(v) && (mixed || STRONG.test(v)) && !OTHER.test(v); // (also the word of a test run)
  if (kind === 'pw' && /[a-z]/.test(name)) return v.length > 6 && (mixed || STRONG.test(v)) && !OTHER.test(v);
  if (kind === 'pw' || (kind === 'sure' && CHOSEN.test(name))) {
    if (/^\d{4,}$/.test(v)) return true;
    return v.length > 3 && isOdd(v) && !OTHER.test(v) && !(/^[A-Za-z_$.]+$/.test(v) && !!kindOf(v)); // passwordHash
  }
  return v.length >= (kind === 'key' && /[a-z]/.test(name) ? 16 : 8) && mixed && !OTHER.test(v) && strange(v) >= 0.5;
}

const QUOTES = '"\'`';
const isSpace = (c: string): boolean => /\s/.test(c);

/** End of the text in quotes that starts at `i` (the first character inside); `escapes` = backslashes before the opening quote. */
function quotedEnd(s: string, i: number, quote: string, escapes: number): number {
  for (let j = i; j < s.length; j++) {
    if (s[j] !== quote) continue;
    let n = 0;
    while (j - n - 1 >= i && s[j - n - 1] === '\\') n++;
    if (escapes === 0 ? n % 2 === 0 : n <= escapes) return j - Math.min(n, escapes);
  }
  return s.length; // cut off, or never closed
}

/** The innermost quote that is open at `i` on its line (of a long line only the end counts). */
function openQuote(s: string, i: number): { quote: string; escapes: number } | undefined {
  const open: Array<{ quote: string; escapes: number }> = [];
  const from = Math.max(0, i - 2000);
  for (let j = from + s.slice(from, i).lastIndexOf('\n') + 1, n = 0; j < i; j++) {
    if (s[j] === '\\') { n++; continue; }
    if (QUOTES.includes(s[j])) {
      const at = open.findLastIndex((q) => q.quote === s[j] && q.escapes === n);
      if (at < 0) open.push({ quote: s[j], escapes: n });
      else open.length = at; // closed, with whatever was open inside it (an apostrophe)
    }
    n = 0;
  }
  return open.at(-1);
}

/** Where that quote ends; without one the end of the line. */
function headerEnd(s: string, i: number): number {
  const line = /[\r\n\u2028\u2029]|\\[rn]/g;
  line.lastIndex = i;
  const end = line.exec(s)?.index ?? s.length;
  const q = openQuote(s, i);
  return q ? Math.min(end, quotedEnd(s, i, q.quote, q.escapes)) : end;
}

/** `ask("Password: ")`: does the quote in front of `i` end the text that holds the name? What follows is code, not a value. */
function endsText(s: string, i: number): boolean {
  if (/^[ \t]*\r?\n\s*[A-Za-z_$][\w$.]*\(/.test(s.slice(i, i + 200))) return true;
  if (!/^(?:\)(?!\w)|,\s)/.test(s.slice(i, i + 2))) return false;
  const escapes = /\\*$/.exec(s.slice(Math.max(0, i - 9), i - 1))![0].length;
  const open = openQuote(s, i - 1);
  return open?.quote === s[i - 1] && open.escapes === escapes;
}

/** `[from, to)` is what gets replaced, `next` = where reading goes on. */
interface Value { from: number; to: number; next: number; quoted: boolean }

/** One value starting at `i`. `header` = it can hold spaces and quotes. */
function readValue(s: string, i: number, header: boolean): Value {
  const open = /\\{0,7}["'`]/y;
  open.lastIndex = i;
  const m = open.exec(s);
  if (m) {
    const from = open.lastIndex;
    let to = quotedEnd(s, from, m[0][m[0].length - 1], m[0].length - 1);
    let next = to < s.length ? to + m[0].length : to;
    // a shell joins what follows a quote without a space ('it'"'"'s'): the same word
    // (but the quote that ends the text around it does not go on with it: echo 'NAME="value"' >> .env)
    const isJoined = m[0].length === 1 && next < s.length && QUOTES.includes(s[next]) && (QUOTES.includes(s[next + 1] ?? ' ') || openQuote(s, i)?.quote !== s[next]);
    while (isJoined && next < s.length && QUOTES.includes(s[next])) {
      to = quotedEnd(s, next + 1, s[next], 0);
      next = Math.min(s.length, to + 1);
    }
    return { from, to, next, quoted: true };
  }
  let to = header ? headerEnd(s, i) : i;
  if (!header) while (to < s.length && !isSpace(s[to]) && !/["'`<>|]/.test(s[to])) to++;
  while (to > i && (header ? /[\s\\]/ : /[,;)}\].\\]/).test(s[to - 1])) to--; // the punctuation behind the value
  return { from: i, to, next: Math.max(to, i + 1), quoted: false };
}

const PART = /["'`|<>]([A-Za-z0-9][^\s"'`|<>]*)/y;
/**
 * Where a value without quotes really ends: `x7|Kq9mZ4`. One of these signs ends it, but between two letters or digits it can
 * be a sign of the value like any other, unless a text of its own begins there: "Dana's", a tag, a file, the next command.
 */
function wordEnd(s: string, from: number, to: number, head: string): number {
  for (;;) {
    PART.lastIndex = to;
    const m = /[A-Za-z0-9]/.test(s[to - 1]) ? PART.exec(s) : null;
    if (!m) return to;
    const sign = m[0][0];
    const part = m[1].replace(/(?<![,;)}\].\\])[,;)}\].\\]+$/, '');
    if (sign === '"' || sign === "'") {
      if (/^(?:[a-z]|ll|re|ve)$/.test(part) || (to - from < 2 && (!isOdd(part) || (/f/i.test(s[from]) && part.includes('{'))))) return to; // Dana's, b"word", f"user-{name}"
    } else {
      const like = ((/\d/.test(part) && /[A-Za-z]/.test(part)) || STRONG.test(part)) && !/^[a-z]+\d{0,2}$|^[A-Za-z_][\w.-]*[=:(]/.test(part) && !FILE.test(part) && !METHOD.test(part); // (not `python3`)
      const tag = /^<[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/.test(s.slice(to, to + 300)) || (sign === '>' && head.lastIndexOf('<') > head.lastIndexOf('>'));
      if (!like || tag || (sign === '|' && /^[\s>]*\|/.test(head))) return to;
    }
    to += 1 + part.length;
  }
}

/** The beginning of a value. Most are short, and one that stays is met again at the next name: what goes on for longer is read to its end only when it is masked. */
function readNear(s: string, i: number, header: boolean): Value & { cut: boolean } {
  const start = Math.max(0, i - 2000);
  const near = s.slice(start, i + 1024);
  const v = readValue(near, i - start, header);
  return { from: v.from + start, to: v.to + start, next: v.next + start, quoted: v.quoted, cut: i + 1024 < s.length && !/[\s"'`<>|]/.test(near.slice(v.to)) };
}

/** Hebrew names of secrets. */
const HEBREW = /ססמ[אה]|סיסמ(?:אות|[אהת](?:נו|[יוךםן])?)|טוקן|מפתח (?:ה-?)?(?:API|גישה|סודי|פרטי|הצפנה)|קוד (?:ה-?)?(?:גישה|אימות|כניסה|סודי|אישור|הפעלה|שחזור|חד[- ]פעמי)/;
const NAME = new RegExp(`[A-Za-z_][\\w.$-]*|${HEBREW.source}`, 'g');
/** Before "key" or "code": two words that name a secret in a sentence. */
const KEY_WORD = /\b(?:api|access|secret|private|signing|encryption|auth|license|licence|service|activation|recovery|backup|verification|security|login|pin|sms|one-time)[ \t]+$/i;
const Q = '\\\\{0,7}["\'`]'; // a quote, also one that is escaped inside a string
/** What may stand between a name and its value: `"name": `, `['name'] = `, `name?: `, `name := `, `**name**: `, `**name:** ` (the groups: the marks before and behind the sign). */
const BETWEEN = new RegExp(`(?:${Q})?\\]?\\??([*_~\`]{0,3})[ \\t]{0,8}(?:=>|:=|={1,3}|:)([*_~\`]{1,3}(?=\\s))?[ \\t]{0,8}(?:[*_~]{1,3}(?=${Q}))?(?:(?:\\\\|\`|\\^)?\\r?\\n[ \\t]{1,40})?`, 'y');
const BLOCK = /[|>][-+\d]{0,2}(?:[ \t]*\r?\n|[ \t]+(?!["'`]))/y; // YAML: the value is the block under the name
const GAP = /["']?(?:[ \t]|[\\`^]\r?\n)+/y;
const COMMA = new RegExp(`["'\`]\\s{0,4},\\s{0,4}(?=${Q}[^-])`, 'y'); // ["--password", "value"]
const IS = /([*_~`"']{0,3})[ \t]+(?:is|was)[ \t]*:?[ \t]+/y;
/** process.env.DB_PASSWORD || "value" */
const DEFAULT = new RegExp(`(?<=\\benv(?:\\.|\\[["'])[A-Z][A-Z0-9_]{0,80})(?:["']\\])?\\s{0,4}(?:\\|\\||\\?\\?)\\s{0,4}(?=${Q})`, 'y');
/** Behind a name in Markdown: the type or the state of the value, not the value. */
const STATE = /^(?:str|int|integer|bool|float|double|list|dict|tuple|bytes|object|array|char|varchar|text|uuid|json|enum|callable|nullable|hidden|masked|redacted|unchanged|changed|removed|rotated|revoked|expired|missing|empty|unset|done|fixed|same)$/i;
/** Commands that take a name and its value as two words. (Each switch in front of the name has one way to be read: see the head.) */
const SETTER = /(?:\bsetx\s+(?:\/m\s+)?|\b(?:config|configure|user-secrets|secrets?)\s+set\s+(?:-[\w-]+\s+)*["']?\S{0,100}|\bgit\s+config\s+(?:-[\w-]+\s+)*["']?)$/i;
/** "for the shop", "(staging)" */
const OF = '(?:[ \\t]+(?:for|of|to|on|in|at|from)\\b(?:https?://[^\\s|]{1,100}?(?=:?\\s)|[^\\n:=|]){1,40}?|[ \\t]{1,2}\\([^()\\n|]{1,40}\\))';
const CELL = new RegExp(`(?:${Q})?[*_~\`]{0,3}(?:${OF})?:?[*_~\`]{0,3}[ \\t]*\\|[ \\t]*`, 'y');
/** "הסיסמה של המנהל: value", "הסיסמה היא value", and with nothing in between "הסיסמה שלי value" */
const HEBREW_SIGN = new RegExp(`[^\\n:=|]{0,24}?(?:[*_~\`"']{0,3}[ \\t]{0,3}[:=](?:[*_~\`]{1,3}(?=\\s))?|[ \\t](?:היא|הוא|זה|זו)(?=[\\s:]):?)\\s{0,3}(?:[*_~]{1,3}(?=${Q}))?`, 'y');
const HEBREW_NEXT = new RegExp(`[*_~\`"']{0,3}(?:[ \\t]+(?:של(?:י|ו|ה|ך|נו|הם)|של [א-ת]+|ה(?:חדש|ישנ|זמני|נוכחי|ראשי|נכונ)[א-ת]?|ל[א-ת]+))?[ \\t]+(?:[*_~]{1,3}(?=${Q}))?`, 'y');
/** "to X", "ל-X", "של admin ל-X"; "should be X", "צריכה להיות X" */
const WHOSE = `[*_~\`"']{0,3}(?:[ \\t]+של[ \\t]+[\\w.-]{1,20}|(?:[ \\t]+[א-ת]{2,12}){0,2}?)[ \\t]+`;
const TO = new RegExp(`${WHOSE}(?:to:?[ \\t]+(?:be[ \\t]+)?|ל(?:[-־–][ \\t]?|[ \\t]+))`, 'y');
const WILL_BE = new RegExp(`${WHOSE}(?:(?:should|must|shall|will|can)[ \\t]+be|(?:(?:צריכה|צריך|חייבת|חייב|אמורה|אמור)[ \\t]+)?(?:להיות|תהיה|יהיה)):?[ \\t]+`, 'y');
/** The next words of the same part of a sentence, at most so many. */
const WORDS = (most: number, not = ''): string => `(?:[ \\t]+${not}[^\\s,;:!?]{0,39}[^\\s,.;:!?]){0,${most}}`;
/** In front of "the password to X": a verb that gives it a new value. "Send the password to X" says where it goes. */
const CHANGED = new RegExp(`(?:(?<![\\w-])(?:chang|(?:re-?)?set|updat|switch|rotat|modif)(?:e|ed|es|ing|s|ting|y|ied|ies)?`
  + WORDS(6, '(?!(?:send|sent|give|gave|add|added|save|saved|post|posted|pass|passed|copy|copied|write|wrote|move|moved|up|it|them|then)\\b)')
  + `|(?<![א-ת])(?:שנ[היו](?=[ \\t]+(?:$|(?:[^\\s]{1,40}[ \\t]+){0,2}את[ \\t]))|[ולתנאימש]{1,2}שנ(?:ה|י|ו|ות)|[א-ת]{0,2}(?:שינ[א-ת]{1,4}|שונ(?:ה|תה)|חלי?[פף][א-ת]{0,3}|עי?דכ[א-ת]{1,4}|גדי?ר[א-ת]{0,3}|אי?פו?ס[א-ת]{0,3}|קבו?ע[א-ת]{0,3}))(?:${WORDS(3)}[ \\t]+ו?את${WORDS(3)})?`
  + ')[ \\t]+(?:[א-ת]{1,3}-?)?[*_~`"\'(]{0,3}$', 'i');
/** The value alone on the next line, or as the only line of a code block. Not another label, a name with its value or the beginning of a list. */
const BELOW = '[ \\t]{0,8}(?:\\r?\\n[ \\t]{0,8}){1,2}(?:`{3}[\\w-]{0,12}[ \\t]{0,8}\\r?\\n[ \\t]{0,8})?(?=[^\\s]{3,200}[^\\s:,({[][ \\t]{0,8}(?:[\\r\\n]|$))(?![*_~`"\']{0,3}[A-Za-z_][\\w.-]{0,80}=[^\\s=])';

/**
 * How much a place says about what stands there. `sure`: it is the value. `label`: the same for a name in Markdown, where
 * documents also say what kind of value it is. `odd`: unless it is a plain word (a sentence). `look`: only what looks like
 * a secret. `code`: that, and no name of code without a digit. `loose`: that, with a digit or a sign like "!". `told`: that,
 * and nothing that a sentence says about a secret ("12-characters"). `bare`: nothing but a space in between, the most
 * careful one.
 */
type Trust = 'sure' | 'label' | 'odd' | 'look' | 'code' | 'loose' | 'told' | 'bare';
/** An address, the prompt of a shell, "12-characters", a constant: they stand where the value could stand. */
const NOT_TOLD = /^[^\s@]+@[\w-]+(?:\.[\w-]+)*(?:\.[A-Za-z]{2,}|:[~/]\S*)$|^\d{1,4}-(?:char|sign|digit|letter|symbol|bit|byte|word|part|factor|step|second|minute|hour|day|week|month|time|way)[a-z]*$|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const FIELD = '(?:name|key|id|type|variable|var|env|label|field|property|parameter|param|setting|title)';
const HOLDS = '(?:value|val|content|data|default(?:_?value)?|text|secret(?:[_-]?string)?|plaintext|body|string)';
const OTHER_FIELD = `(?:${Q})?[\\w-]{1,40}(?:${Q})?\\s{0,4}[:=]\\s{0,4}(?:\\\\{0,7}"[^"\\n]{0,80}"|'[^'\\n]{0,80}'|\\[[^\\]\\n]{0,80}\\]|[^\\s,;{}<>"'[]{1,200}(?![^\\s,;{}<>"'[]))\\s{0,4}[,;]?\\s{0,40}`;
const IN_FIELD = new RegExp(`(?:^|[\\s{[(,;<"'\`\\\\-])${FIELD}(?:${Q})?(?:\\s{0,4}[:=]\\s{0,4}|\\s{1,4})(?:${Q})?[\\w./:#-]{0,60}$`, 'i');
/** { "value": "...", "key": "API_TOKEN" } */
const VALUE_BEFORE = new RegExp(`(?:^|[\\s{[(,;<"'\`\\\\])${HOLDS}(?:${Q})?\\s{0,4}[:=]\\s{0,4}(?:${Q}([^\\n"'\`]{1,120}?)\\\\{0,7}["'\`]|([^\\s,;{}<>"'\`]{1,120}))\\s{0,4}[,;]?\\s{0,40}(?:${OTHER_FIELD}){0,2}(?:${Q})?${FIELD}(?:${Q})?\\s{0,4}[:=]\\s{0,4}(?:${Q})?[\\w./:#-]{0,60}$`, 'i');
const TEXT_END = /<|\]\]>|[\r\n]|$/;
/** The other ways from a name to its value, in this order. `stop`: where the text ends that holds the value; `closed`: a closing tag has to follow. */
const WAYS: Array<{ re: RegExp; trust: Trust; before?: RegExp; stop?: RegExp; closed?: boolean; oneWord?: boolean; sentence?: boolean }> = [
  // <password>value</password>, <string name="api_key">value</string>, <b>Password</b>: value, <td>Password</td><td>value</td>
  { re: /(?:\s[^<>]{0,200}[^<>/])?>\s{0,80}(?:<!\[CDATA\[)?/y, trust: 'sure', stop: TEXT_END, closed: true, before: /<(?:[\w-]{1,40}:)?$/ },
  { re: /["'][^<>]{0,200}>\s{0,20}(?:<value>\s{0,20})?/y, trust: 'look', stop: TEXT_END, closed: true, before: /<[A-Za-z][^<>]{0,100}\b(?:name|key|id)\s{0,3}=\s{0,3}["'][\w.:-]{0,60}$/ },
  { re: /:?\s{0,20}<\/[A-Za-z][^<>]{0,60}>(?:\s{0,20}<\/?[A-Za-z][^<>]{0,200}>){0,4}\s{0,20}[:=]?\s{0,4}/y, trust: 'look', stop: TEXT_END },
  // { "name": "DB_PASSWORD", "value": "..." }, also in YAML, as attributes and as switches
  { re: new RegExp(`(?:${Q})?\\s{0,20}[,;{]?\\s{0,40}(?:${OTHER_FIELD}){0,3}?(?:(?:${Q})?${HOLDS}(?:${Q})?\\s{0,4}[:=]\\s{0,4}|--?${HOLDS}(?:\\s{1,4}|[:=]))`, 'iy'), trust: 'look', before: IN_FIELD },
  // getByLabel('Password').fill('...'), fill('#password', '...'), ['password', '...']
  { re: new RegExp(`(?:/[gimsuy]{0,4})?["'\`\\])} ]{1,6}\\.(?:(?:first|last|clear)\\(\\)\\.)?(?:fill|type|pressSequentially|setValue|sendKeys|send_keys|setText|val)\\(\\s{0,4}(?=${Q})`, 'y'), trust: 'sure' },
  { re: new RegExp(`(?:/[gimsuy]{0,4})?["'\`\\])]{1,4}\\s{0,4},\\s{0,4}(?=${Q})`, 'y'), trust: 'code', oneWord: true, before: /\b(?:fill|type|typeText|setValue|send_?[kK]eys|setItem|set|append)\([^\n]{0,80}$/ },
  { re: new RegExp(`["'\`\\]]{1,4}\\s{0,4},\\s{0,4}(?=${Q})`, 'y'), trust: 'bare', oneWord: true },
  // "Password:", "The password for the shop:", "## Password", and the value on a line of its own below (without a ":" the next line may be another name: "address2", "auth2-proxy")
  { re: new RegExp(`[*_~\`"']{0,3}(?:${OF})?[*_~\`"']{0,3}[ \\t]?:[*_~\`]{0,3}${BELOW}`, 'y'), trust: 'told' },
  { re: new RegExp(`[*_~\`]{0,3}${BELOW}(?![*_~\`"']{0,3}(?:[A-Za-z]+\\d{0,2}|(?:[a-z]+\\d{0,2}|\\d{1,2})(?:[-_.](?:[a-z]+\\d{0,2}|\\d{1,2})){1,9})[*_~\`"']{0,3}[ \\t]{0,8}(?:[\\r\\n]|$))`, 'y'), trust: 'told', sentence: true, before: /(?:^|\n)[\s>#*_~`"'-]{0,20}(?:(?:the|my|your|db|admin|root|user|temporary|new|current|initial|default|api|access|secret|wifi)[ \t]+){0,3}$/i },
  // password for the shop: value, password (staging) is value, password - value, password -> value
  { re: new RegExp(`[*_~\`"']{0,3}${OF}[*_~\`"']{0,3}(?:[ \\t]{0,3}[:=][*_~\`]{0,3}(?=\\s)|[ \\t]+(?:is|was)\\b:?)[ \\t]{1,3}`, 'y'), trust: 'look', sentence: true },
  { re: /[*_~`"']{0,3}[ \t]+(?:->|→|[-–—])[ \t]+/y, trust: 'look', sentence: true },
  // the password "value", the password (value), **password** value, user bob password value
  { re: new RegExp(`(?:${Q})?[*_~]{0,3}[ \\t]{1,3}[*_~]{0,3}(?=${Q}\\S)`, 'y'), trust: 'code', sentence: true },
  { re: /[*_~`]{0,3}[ \t]{1,3}\((?=[^\s()]{4,60}\))/y, trust: 'code', stop: /\)/, sentence: true },
  { re: /\s{1,40}/y, trust: 'sure', before: /\b(?:machine\s+\S{1,80}|default)\s+(?:login|user)\s+\S{1,80}\s+$/ }, // .netrc
  { re: /[*_~`]{0,3}[ \t]{1,3}/y, trust: 'bare', sentence: true },
];

/** The value inside `[from, to)`: without blanks, quotes and marks around it, or what stands in the first quotes. */
function inner(s: string, from: number, to: number): Value {
  while (from < to && /[\s*_~"'`\\]/.test(s[from])) from++;
  const quote = from > 0 && QUOTES.includes(s[from - 1]) ? s.indexOf(s[from - 1], from) : -1;
  if (quote >= 0 && quote < to) return { from, to: s[quote - 1] === '\\' ? quote - 1 : quote, next: to, quoted: true };
  while (to > from && /[\s*_~"'`\\]/.test(s[to - 1])) to--;
  return { from, to, next: to, quoted: false };
}

/** The first word of a cell or an element that holds more than the value: only when it has letters and digits. */
function firstWord(s: string, v: Value): Value | null {
  const blank = v.quoted || isCall(s, v.from, '') ? -1 : s.slice(v.from, v.to).search(/\s/);
  if (blank < 0) return v;
  const word = s.slice(v.from, v.from + blank);
  return /\d/.test(word) && /[A-Za-z]/.test(word) ? { ...v, to: v.from + blank } : null;
}

/** An indented block ends before the first line that does not stand further in than the line of its name. `most` = how much of it is enough. */
function blockEnd(s: string, line: number, i: number, most = s.length): number {
  const depth = /^[ \t]*/.exec(s.slice(line, line + 200))![0].length;
  let end = i;
  for (let from = i, until = s.length; from < until;) {
    const stop = s.indexOf('\n', from);
    const to = stop < 0 ? s.length : stop;
    const text = s.slice(from, to);
    if (text.trim()) {
      if (/^[ \t]*/.exec(text)![0].length <= depth) break;
      if (end === i) until = Math.min(until, from + most); // (counted from its first line)
      end = to;
    }
    from = to + 1;
  }
  return end;
}

/** The name `m` in the text: what it is called, what it says about its value, and whether it is one of two words ("API key"). */
function nameAt(s: string, m: RegExpExecArray): { name: string; kind: Kind; label: string } | null {
  const name = m[0].replace(/(?<![.-])[.-]+$/, '');
  const word = /^(?:key|code)$/i.test(name) ? KEY_WORD.exec(s.slice(Math.max(0, m.index - 20), m.index))?.[0] : undefined;
  const kind = word ? 'sure' : kindOf(name);
  return kind && { name, kind, label: word ? word + name : name };
}

/** The value that belongs to the name `m`, or null. `line` = where its line begins, `done` = how far the text is masked already. */
function valueOf(s: string, m: RegExpExecArray, line: number, done: number): Value | null {
  const found = nameAt(s, m);
  if (!found) return null;
  const { name, kind, label } = found;
  const twoWords = label !== name;
  const hebrew = HEBREW.test(name);
  const after = m.index + name.length;
  const before = s.slice(Math.max(0, m.index - 160), m.index);
  const head = s.slice(Math.max(line, m.index - 160), m.index); // of the same line
  const isSwitch = /(?:^|[\s"'`=([])--?$/.test(before);
  const header = /(?:authorization|cookie)$/i.test(name);

  /** `accessToken`, `db_password`: the name of a secret. (Of a password only with a "_" in it: people do write SuperSecret.) */
  const isName = (v: string): boolean => !!kindOf(v) && (v.includes('_') || (!CHOSEN.test(name) && isOdd(v)));

  /** Is `value` the secret? */
  function goes(value: string, quoted: boolean, trust: Trust): boolean {
    if (HARMLESS.test(value.trim().replace(/^\(([^()]*)\)$/, '$1')) || (!quoted && isReference(value))) return false; // (also "(optional)")
    if (hebrew && !quoted && (value.length < 4 || !/^[!-~]+$/.test(value))) return false; // the sentence goes on
    const v = quoted ? value : value.replace(/(?<![.,;:!?])[.,;:!?]+$/, '');
    if (!v || (FILE.test(name) && /^\d[\d:,–-]*$/.test(v))) return false; // (tokens.ts:120-131)
    if (kind === 'sure' && (trust === 'sure' || trust === 'label' || trust === 'odd')) {
      if (/^(?:\d{1,7}(?:\.\d+)?|\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?[kKmMbB%])$/.test(v) && !twoWords && !hebrew && !CHOSEN.test(name)) return false; // max_tokens = 4096
      if (/pwd$/i.test(name) && /^(?:[a-z]:)?[\\/~.]/i.test(value)) return false; // PWD=/home/demo is a folder
      if (trust === 'label' && !/^\d{4,}$/.test(v) && (STATE.test(v) || OTHER.test(v) || METHOD.test(v) || FILE.test(v) || isCode(v) || isReference(v) || (/^[A-Za-z_$]+$/.test(v) && isName(v)))) return false;
      return trust !== 'odd' || quoted || isOdd(v.split(/\\[nrt]/)[0]);
    }
    if (kind === 'pw' && isSwitch) return true;
    if (!looksSecret(v, label, kind)) return false;
    if (kind === 'pin' || trust === 'sure' || trust === 'label' || trust === 'odd' || trust === 'look') return true;
    if (/^[A-Za-z_$.]+$/.test(v) || (/^[A-Za-z_$.-]+$/.test(v) && !!kindOf(v))) return false; // `accessToken`, `my-secret`
    if (trust === 'code') return true;
    if (!(/\d/.test(v) && /[A-Za-z]/.test(v)) && !STRONG.test(v)) return false;
    if (trust === 'told') return !NOT_TOLD.test(v) && !METHOD.test(v.slice(0, v.lastIndexOf('-'))) && !(/^[A-Za-z_$][\w$]*$/.test(v) && isName(v));
    return trust === 'loose' || (v.length > 6 && strange(v) >= 0.5 && !/^[0-9a-f]{7,40}$/.test(v));
  }

  const masked = (at: number): Value => ({ from: at, to: at, next: at + MASK.length, quoted: false }); // done by one of the other rules; what stands behind it is not part of the value

  function read(at: number, trust: Trust, oneWord = false): Value | null {
    if (at >= s.length) return null;
    const line = header && (trust === 'sure' || trust === 'label'); // (in a sentence a cookie is only a word)
    let v = readNear(s, at, line);
    if (!v.quoted) {
      const text = s.slice(v.from, v.to);
      const open = /^(?:\*{1,3}|~~|__?)(?=[^\s*_~])/.exec(text)?.[0]; // **value**
      const close = open ? s.slice(0, v.from + 500).indexOf(open, v.from + open.length) : -1;
      const last = /(?:\*{1,3}|~~|__)$/.exec(text)?.[0]; // **name: value**
      if (open && close > 0 && (open[0] === '_' ? close < v.to && !/\w/.test(s[close + open.length] ?? '') : !s.slice(v.from, close).includes('\n'))) v = { ...v, from: v.from + open.length, to: close, next: close + open.length };
      else if (last && head.includes(last)) v = { ...v, to: v.to - last.length };
      else if (hebrew) while (v.to < s.length && /[!-~]/.test(s[v.to])) v.to++;
    }
    let value = s.slice(v.from, v.to);
    if (value.startsWith(MASK)) return masked(v.from);
    if (v.quoted ? endsText(s, v.from) : isCall(s, v.from, head)) return null;
    // a header keeps nothing of its value but the reference a script puts in: `Bearer ${token}`
    if (line) value = value.replace(/^(?:Bearer|Basic|Token|Digest)\s+/i, '');
    if ((oneWord && /\s/.test(value)) || !goes(value, v.quoted, trust)) return null;
    if (v.cut) return readValue(s, at, line);
    const to = v.quoted || line ? v.to : wordEnd(s, v.from, v.to, head);
    return { ...v, to, next: Math.max(v.next, to) };
  }

  /** What stands between `at` and `to`: a cell, the text of an element. */
  function readInside(at: number, to: number, trust: Trust, whole = false): Value | null {
    const all = inner(s, at, Math.min(to, at + 500));
    const v = whole ? all : firstWord(s, all);
    if (!v) return null;
    const value = s.slice(v.from, v.to);
    if (value.startsWith(MASK)) return masked(v.from);
    return !value.startsWith('{') && goes(value, v.quoted, trust) ? { ...v, next: v.to } : null;
  }

  TO.lastIndex = WILL_BE.lastIndex = after;
  if (!FILE.test(name) && !/^pass$/i.test(name)) {
    const v = TO.test(s) && CHANGED.test(before) ? read(TO.lastIndex, 'told') : WILL_BE.test(s) ? read(WILL_BE.lastIndex, 'told') : null;
    if (v && !/^.?[*_~`"']{0,3}[ \t]{0,3}[:=]\s/.test(s.slice(v.to - 1, v.to + 9))) return v; // ("ל-X: value": the password for X)
  }
  if (hebrew) {
    HEBREW_SIGN.lastIndex = HEBREW_NEXT.lastIndex = after;
    const v = (HEBREW_SIGN.test(s) && read(HEBREW_SIGN.lastIndex, /[*_~`]/.test(s.slice(after, HEBREW_SIGN.lastIndex)) ? 'label' : 'sure')) || (HEBREW_NEXT.test(s) && read(HEBREW_NEXT.lastIndex, 'loose'));
    if (v) return v;
  }
  BETWEEN.lastIndex = after;
  const between = BETWEEN.exec(s);
  if (between && !/^(?:<\/[A-Za-z]|[ \t]{0,8}\r?\n)/.test(s.slice(BETWEEN.lastIndex, BETWEEN.lastIndex + 10))) { // (<b>Password:</b> and a label above its value are two of the other ways)
    const marks = between[2] ?? '';
    // marks behind the sign belong to the name only when they were opened in front of it; else they are the value: ***
    const own = !!marks && [...marks].every((c) => head.includes(c) || name.startsWith(c));
    const at = marks && !own ? after + between[0].indexOf(marks, between[0].search(/[:=]/)) : BETWEEN.lastIndex;
    BLOCK.lastIndex = at;
    const block = BLOCK.exec(s);
    if (block?.[0].endsWith('\n')) {
      const below = BLOCK.lastIndex;
      const near = inner(s, below, blockEnd(s, line, below, 2000)); // (read to its end only when it is masked, as in `readNear`)
      if (s.startsWith(MASK, near.from)) return masked(near.from);
      if (!goes(s.slice(near.from, Math.min(near.to, near.from + 1024)), true, 'sure')) return null;
      const v = inner(s, below, blockEnd(s, line, below));
      return { ...v, next: v.to };
    }
    if (block) return read(BLOCK.lastIndex, 'look');
    const dressed = own || !!between[1];
    // **Token:** the text goes on behind a plain word: a sentence about it
    if (twoWords || (dressed && /^\p{L}+[,.;:]?[ \t]+\p{L}/u.test(s.slice(at, at + 60)))) return read(at, 'odd');
    return read(at, dressed ? 'label' : 'sure');
  }
  if (isSwitch || SETTER.test(before)) {
    GAP.lastIndex = COMMA.lastIndex = after;
    if (GAP.test(s) && !/^--?[A-Za-z]/.test(s.slice(GAP.lastIndex, GAP.lastIndex + 3))) return read(GAP.lastIndex, 'sure');
    return COMMA.test(s) ? read(COMMA.lastIndex, 'sure') : null;
  }
  if (/SetEnvironmentVariable\(\s*["']$/i.test(before)) {
    COMMA.lastIndex = after;
    return COMMA.test(s) ? read(COMMA.lastIndex, 'sure') : null;
  }
  IS.lastIndex = DEFAULT.lastIndex = after;
  const is = IS.exec(s);
  if (is) return read(IS.lastIndex, is[1] ? 'loose' : 'odd');
  if (DEFAULT.test(s)) return read(DEFAULT.lastIndex, 'label');
  if (FILE.test(name)) return null;

  CELL.lastIndex = after;
  if ((/^[\s>]*\|/.test(s.slice(line, line + 40)) || /^[\s>*_~`-]*$/.test(head)) && CELL.test(s)) {
    const stop = /(?<!\\)\||[\r\n]/g;
    stop.lastIndex = CELL.lastIndex;
    return readInside(CELL.lastIndex, stop.exec(s)?.index ?? s.length, 'look');
  }
  for (const way of WAYS) {
    if ((way.before && !way.before.test(before)) || (way.sentence && /(?:^|--)pass$/i.test(name))) continue; // ("pass `--scope`": a verb)
    way.re.lastIndex = after;
    if (!way.re.test(s)) continue;
    const at = way.re.lastIndex;
    const to = way.stop ? at + s.slice(at, at + 500).search(way.stop) : at;
    if (way.closed && !/^\s{0,80}(?:\]\]>|<\/)/.test(s.slice(to, to + 90))) continue;
    // (<ForgotPassword>Forgot your password?</ForgotPassword> is a part of a page)
    const v = way.stop ? readInside(at, to, way.trust, way.trust === 'sure' && /^[a-z]/.test(name)) : read(at, way.trust, way.oneWord);
    if (v) return v;
  }
  if (!IN_FIELD.test(before)) return null;
  const start = Math.max(done, m.index - 320);
  const first = VALUE_BEFORE.exec(s.slice(start, m.index));
  const value = first?.[1] ?? first?.[2];
  if (!first || !value || value.startsWith(MASK) || !goes(value, true, 'look')) return null;
  const from = start + first.index + first[0].indexOf(value, first[0].search(/[:=]/));
  return { from, to: from + value.length, next: after, quoted: true };
}

/** 1 of the head: values with a telling name. */
function maskNamed(s: string): string {
  let out = '';
  let done = 0;
  let line = 0;
  let nextLine = s.indexOf('\n') + 1;
  NAME.lastIndex = 0;
  for (let m = NAME.exec(s); m; m = NAME.exec(s)) {
    while (nextLine && nextLine <= m.index) nextLine = s.indexOf('\n', line = nextLine) + 1;
    const behind = NAME.lastIndex;
    const v = valueOf(s, m, line, done);
    NAME.lastIndex = Math.max(behind, v?.next ?? 0);
    if (!v || v.to <= v.from) continue;
    out += s.slice(done, v.from) + MASK;
    done = v.to;
  }
  return out + s.slice(done);
}

/** A table with the names in its first row: | user | password |, and the values below them. */
function maskColumns(s: string): string {
  if (!/-:?[ \t]*[|+]/.test(s)) return s;
  const lines = s.split('\n');
  const cells = (line: string): string[] => line.split(/(?<!\\)\|/);
  const edge = (row: string[]): number => (/^[\s>]*$/.test(row[0]) ? 1 : 0); // the row begins with a "|"
  for (let i = 1; i < lines.length; i++) {
    if (!/^[ \t>]*(?=[|+:-])[|+]?(?:[ \t]*:?-+:?[ \t]*[|+])+(?:[ \t]*:?-+:?)?[ \t\r]*$/.test(lines[i])) continue;
    const names = cells(lines[i - 1]);
    const columns = names.slice(edge(names)).map((cell) => {
      let last: ReturnType<typeof nameAt> = null;
      const start = /^\s*\(/.test(cell) ? cell.length : /^[\s*_~`"']*/.exec(cell)![0].length;
      for (const m of cell.matchAll(NAME)) last = nameAt(cell, m as RegExpExecArray) ?? (m.index <= start ? last : null);
      return last;
    });
    if (!columns.some(Boolean)) continue;
    while (i + 1 < lines.length && lines[i + 1].includes('|')) {
      const row = cells(lines[++i]);
      const first = edge(row);
      lines[i] = row.map((cell, n) => {
        const c = columns[n - first];
        const v = c ? firstWord(cell, inner(cell, 0, cell.length)) : null;
        return c && v && looksSecret(cell.slice(v.from, v.to), c.label, c.kind) ? cell.slice(0, v.from) + MASK + cell.slice(v.to) : cell;
      }).join('|');
    }
  }
  return lines.join('\n');
}

/** The password part of a link: `scheme://user:password@host`, also with the signs in it that should have been encoded. */
function maskLinkLogin(whole: string, scheme: string, rest: string): string {
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  let at = authority.lastIndexOf('@');
  if (at < 0) {
    const colon = authority.indexOf(':');
    if (colon < 0 || /^\d{0,5}$/.test(authority.slice(colon + 1))) return whole; // host:port
    at = rest.lastIndexOf('@');
    if (at < 0) return whole;
  }
  const login = rest.slice(0, at);
  const colon = login.indexOf(':');
  if (colon < 0) return login.length >= 16 || looksRandom(login) ? `${scheme}${MASK}${rest.slice(at)}` : whole;
  if (HARMLESS.test(login.slice(colon + 1))) return whole;
  return `${scheme}${login.slice(0, colon)}:${MASK}${rest.slice(at)}`;
}

const VALUE = `("(?:\\\\.|[^"\\\\])*"?|'[^']*'?|[^\\s"'\`|;&<>]+)`;
/** The rest of a command up to a switch, also over a line break. */
const REST = '(?:[^\\n|;&]|[\\\\`^]\\r?\\n){0,300}?';
/** Where a command can begin: not in the middle of a sentence. */
const START = '(?:^|[\\n;&|(`\'":>$#][ \\t]{0,3})';
/** Switches that say nothing by their name: `curl -u user:password`, `http -a user:password`. */
const LOGIN = new RegExp(`((?:^|\\s)(?:-u|-U|--user|--proxy-user)(?:\\s+|=)|\\bcurl(?:\\.exe)?\\b${REST}\\s-[A-Za-z]{0,8}u[ \\t]*|\\b(?:https?|xhs?)(?=[ \\t])${REST}\\s(?:-a|--auth)(?:\\s+|=))${VALUE}`, 'g');
/** Commands that take a password without a telling name in front of it: `sshpass -p`, `mysql -pSECRET`, `net user name SECRET`. */
const COMMAND = new RegExp(`(${[
  `\\b(?:sshpass|psexec(?:64)?|paexec|mongo(?:sh|dump|restore|export|import)?|cqlsh|(?:docker|podman|az|helm|oras|registry)\\s+login)\\b${REST}\\s-p\\s+`,
  `\\b(?:zip|unzip|sqlcmd|osql|bcp|mosquitto_\\w+)\\b${REST}\\s-P\\s+`,
  `\\bredis-cli\\b${REST}\\s-a\\s+|\\bldap[a-z]+\\b${REST}\\s-w\\s+|\\bopenssl\\s+enc\\b${REST}\\s-k\\s+`,
  `\\b(?:mysql\\w*|mariadb[\\w-]*|7z[az]?|u?n?rar|sshpass)\\b${REST}\\s-p(?=[^\\s-])|\\b(?:sqlcmd|osql|bcp)\\b${REST}\\s-P(?=[^\\s-])`,
  `\\bsigntool(?:\\.exe)?\\b${REST}\\s/p\\s+|\\bschtasks(?:\\.exe)?\\b${REST}\\s/rp\\s+|\\b(?:xfreerdp3?|wlfreerdp|mstsc)\\b${REST}\\s/p:`,
  `\\b(?:smbclient|rpcclient|smbget|smbcacls)\\b${REST}\\s(?:-U|--user(?=[\\s=]))(?:\\s+|=)?["']?[^\\s%"'|;&]{1,80}%`,
  `\\bhtpasswd[ \\t]+(?:-\\w+[ \\t]+){0,6}?-(?=\\w*b)\\w+[ \\t]+(?:-\\w+[ \\t]+){0,6}(?:[^\\s|;&]+[ \\t]+){1,2}(?=[^\\s|;&]+[ \\t]*(?:$|[\\r\\n|;&"'\`)]))`,
  `${START}net1?(?:\\.exe)?[ \\t]+user[ \\t]+(?:"[^"\\n]*"|[^\\s"/]+)[ \\t]+(?![/*])|\\bnet1?(?:\\.exe)?[ \\t]+use[ \\t]+(?:[A-Za-z*]:?[ \\t]+)?(?:"\\\\{2,8}[^"\\n]+"|\\\\{2,8}[^\\s"']+)[ \\t]+(?![/*])`,
  `\\bgh\\s+secret\\s+set\\b${REST}\\s(?:--body(?:\\s+|=)|-b\\s*)`,
  `(?:--password-stdin|\\bsecrets?\\s+(?:set|put|add|create))\\b${REST}<<<\\s*`,
  '\\bIDENTIFIED\\s+(?:WITH\\s+\\S{1,60}\\s+)?BY\\s+(?:PASSWORD\\s+)?(?![?:@%]|["\']?(?:PASSWORD|password)(?![\\w-]))',
  `\\b(?:az\\s+keyvault\\s+secret\\s+set|aws\\s+ssm\\s+put-parameter)\\b${REST}\\s--value(?:\\s+|=)(?!["']?fileb?://)`,
  `\\bssh-keygen\\b${REST}\\s-N\\s+|\\bnetsh\\s+wlan\\b${REST}\\skey=(?!["']?clear\\b)|\\bvault\\s+login\\s+(?=["']?[\\w.-]{8})(?=["']?[A-Za-z_.-]*\\d)`,
].join('|')})${VALUE}`, 'g');
/** `echo SECRET | docker login --password-stdin`, `"SECRET" | gh secret set NAME` */
const PIPED = new RegExp(`(\\b(?:echo|printf|Write-Output)\\s+(?:-\\w+\\s+|["']%s(?:\\\\n)?["']\\s+)?(?=[^\\n|]{1,400}\\|)|${START}(?=["'][^"'\\n]{1,400}["']\\s*\\|))${VALUE}(?=\\s*\\|\\s*[^\\n|;&]{0,200}?(?:--password-stdin|\\s--stdin|\\bsecrets?\\s+(?:set|put|add|create|versions)|\\benv\\s+add|\\bsudo\\s+-S|\\b(?:ch)?passwd)\\b)`, 'g');
/** `fly secrets set NAME=SECRET ...`: every value of it */
const SET = /\bsecrets?(?::|\s+)set\s[^\n|;&]{1,1000}/g;
const SECURE = new RegExp(`(\\bConvertTo-SecureString\\s+(?:-String\\s+)?)${VALUE}`, 'gi');
/** `Login: admin / SECRET`, `login('admin', 'SECRET')`, a line of .pgpass. What stands there has to look like a password. */
const PAIR = new RegExp(`(${[
  '(?:\\b(?:log[ -]?in|sign[ -]?in|credentials?|creds|account|user(?:name)?[ ]?(?:/|and|&|\\+|,)[ ]?pass(?:word)?)\\b|פרטי (?:ה)?(?:התחברות|כניסה|גישה)|משתמש[ ]?(?:ו-?|/[ ]?)סיסמה|כניסה|התחברות)'
    + '[^\\n:=(,{]{0,24}?[*_~`]{0,3}[ \\t]{0,3}[:=][*_~`]{0,3}[ \\t]{0,3}[*_~`"\']{0,3}[\\w.@+-]{1,80}[*_~`"\']{0,3}(?:[ \\t]{1,3}[/|][ \\t]{1,3}|:(?!\\d+\\b))[*_~`]{0,3}',
  '\\b(?:log_?in|sign_?in|authenticate)\\(\\s{0,20}(?:"[^"\\n]{0,80}"|\'[^\'\\n]{0,80}\')\\s{0,4},\\s{0,20}(?=["\'])',
  '(?<![\\w:/.@-])(?:\\*|localhost|[A-Za-z][\\w-]*|[\\w-]+(?:\\.[\\w-]+)+):(?:\\d{4,5}|\\*):[\\w*$.-]+:[\\w*$.@-]+:',
].join('|')})${VALUE}`, 'gi');

const maskWord = (_: string, head: string, value: string): string => (HARMLESS.test(value.replace(/^["']{1,2}|["']{1,2}$/g, '')) ? head + value : head + MASK); // (PowerShell: -N '""')

function maskOdd(whole: string, head: string, value: string): string {
  const quote = /^["']/.exec(value)?.[0] ?? '';
  const inner = quote ? value.slice(1).replace(/["']$/, '') : value.replace(/(?<![.,;:!?)\]}*_~])[.,;:!?)\]}*_~]+$/, '');
  if (!looksSecret(inner, 'password', 'sure') || (/^[A-Za-z_$.]+$/.test(inner))) return whole;
  return head + quote + MASK + value.slice(quote.length + inner.length);
}

function maskLogin(whole: string, head: string, value: string): string {
  const quote = /^["']/.exec(value)?.[0] ?? '';
  const inner = quote ? value.slice(1).replace(/["']$/, '') : value;
  const colon = inner.indexOf(':');
  // `docker run -u 1000:1000` is a user and a group
  if (colon < 0 || /^\d*:\d*$/.test(inner) || HARMLESS.test(inner.slice(colon + 1))) return whole;
  return `${head}${quote}${inner.slice(0, colon)}:${MASK}${quote}`;
}

/** The words that open a wallet: MNEMONIC="abandon ability able ...". Only a row of such words: in `mnemonic: "F"` it is a key of a menu. */
const WALLET = /((?:mnemonic|(?:seed|recovery)[_-]?phrase)["'`]?\s{0,3}[:=]\s{0,3}\\{0,7}["'`]?)((?:[a-z]{3,8}[ \t]{1,3}){5,23}[a-z]{3,8})(?![\w-])/gi;
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE[ ]KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE[ ]KEY(?: BLOCK)?-----|[\s\S]*)/g;
const QUERY = /([?&#](?:amp;)?)([A-Za-z0-9_.%[\]-]{1,60})=([^&#\s"'`<>\\]+)/g;

/** Links that are a key themselves: whoever has one can post there. */
const HOOK = /((?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks|(?<![\w-])[\w-]{1,63}\.webhook\.office\.com\/webhookb2|outlook\.office(?:365)?\.com\/webhook|hooks\.zapier\.com\/hooks\/\w+|hook\.(?:[\w-]+\.)?(?:make|integromat)\.com|maker\.ifttt\.com\/\w+\/[\w-]+\/(?:json\/)?with\/key)\/)([\w@%.~+/-]+)/gi;
/** The same for a link that signs somebody in or sets a new password, when what follows looks like an id. */
const ONE_TIME = /(:\/\/[^\s"'`<>\\]{1,300}?\/(?:reset(?:-password)?|password-reset|verify(?:-email)?|confirm(?:-email)?|activate|activation|invit(?:e|es|ation)|join|magic(?:-?link)?|webhooks?(?:-test)?)\/)([\w.~=-]{8,})/gi;

/** A password that was copied from a page or a chat often has a blank of another kind in front of it, or a sign that turns the direction of writing around it. */
const BLANK = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
const UNSEEN = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Replaces everything in `text` that looks like a password, a token or a key. Asked twice, the answer stays the same. */
export function maskSecrets(text: string): string {
  if (!text) return text;
  let s = text.replace(BLANK, ' ').replace(UNSEEN, '').replace(PRIVATE_KEY, MASK);
  s = s.replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s"'`<>\\]+)/gi, maskLinkLogin);
  s = s.replace(QUERY, (whole, lead: string, name: string, value: string) => (
    (QUERY_NAME.test(name) || isSecretName(name)) && !HARMLESS.test(value) && !(isSecretName(name) && /^\d{1,7}$/.test(value)) ? `${lead}${name}=${MASK}` : whole));
  s = s.replace(HOOK, (_, head: string) => head + MASK);
  s = s.replace(ONE_TIME, (whole, head: string, id: string) => (/\d/.test(id) && /[A-Za-z]/.test(id) && strange(id) > 0 && !FILE.test(id) ? head + MASK : whole));
  s = s.replace(SECURE, maskWord).replace(LOGIN, maskLogin).replace(COMMAND, maskWord).replace(PIPED, maskWord);
  s = s.replace(SET, (command) => command.replace(new RegExp(`(\\s[A-Za-z_][\\w.-]*=)${VALUE}`, 'g'), maskWord));
  s = s.replace(PAIR, maskOdd);
  s = s.replace(WALLET, (whole, head: string, words: string) => (/\b(?:the|and|are|was|not|has|its|your|our|which|from|with)\b/i.test(words) ? whole : head + MASK)); // (a sentence about them)
  s = maskNamed(maskColumns(s));
  s = s.replace(/\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=:-]{8,})/gi, (whole, scheme: string, gap: string, value: string) => (
    value.length >= 20 || /\d|[a-z][A-Z]|=/.test(value) ? `${scheme}${gap}${MASK}` : whole));
  s = s.replace(KNOWN, MASK);
  return s.replace(/[A-Za-z0-9_+/=-]{20,}/g, (run) => (looksRandom(run) ? MASK : run));
}
