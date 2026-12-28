// What must not be left of a secret, and what must stay readable. The samples are invented; those with the shape of
// a real service's key are put together here, so that no file of the project holds a text of that shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSecretName, MASK, maskSecrets } from '../../../src/engine/handoff/mask.ts';

const R = 'Zq7Xw2Vb9Nm4Lk1Jh6Gf3Ds8Aa5Pp0Oo'; // 32 signs that look random
const HEX40 = '3f2a9c'.repeat(6) + '3f2a';
const SHAPES: Record<string, string> = {
  anthropic: `sk-${'ant-api03'}-${R}`,
  openai: `sk-${'proj'}-${R}`,
  openaiOld: `sk-${R}`,
  stripe: `sk_${'live'}_${R}`,
  webhook: `whsec_${R}`,
  github: `gh${'p'}_${R}aaaa`,
  githubNew: `github_${'pat'}_${R}_${R}`,
  gitlab: `gl${'pat'}-${R.slice(0, 20)}`,
  slack: `xox${'b'}-1111-2222-${R}`,
  aws: `AK${'IA'}QWERTYUIOPAS1234`,
  google: `AI${'za'}${R}abc`,
  googleAccess: `ya${'29'}.${R}`,
  npm: `npm${'_'}${R}abcd`,
  pypi: `py${'pi'}-${R}`,
  huggingface: `hf${'_'}${R}`,
  sendgrid: `S${'G'}.${R.slice(0, 22)}.${R}`,
  telegram: `12345678${'9:'}${R}abc`,
  jwt: ['ey' + 'JhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJkZW1vIn0', R].join('.'),
};

/** `text` holds `secret`; nothing of it may be left, and masking again changes nothing. */
function gone(text: string, secret: string, keeps: string[] = []): void {
  assert.ok(text.includes(secret), `the sample holds the secret: ${text}`);
  const out = maskSecrets(text);
  assert.ok(!out.includes(secret), `still there: ${out}`);
  // no larger part of it either
  for (let i = 0; i + 6 <= secret.length; i += 3) assert.ok(!out.includes(secret.slice(i, i + 6)), `a part is still there (${secret.slice(i, i + 6)}): ${out}`);
  assert.ok(out.includes(MASK), out);
  for (const k of keeps) assert.ok(out.includes(k), `"${k}" is gone too: ${out}`);
  assert.equal(maskSecrets(out), out, 'masking twice is masking once');
}
const stays = (text: string): void => assert.equal(maskSecrets(text), text);

test('the key shapes of well-known services, on their own and inside a sentence', () => {
  for (const [name, key] of Object.entries(SHAPES)) {
    gone(`use ${key} for the call`, key, ['use ', ' for the call']);
    gone(`(${key})`, key);
    assert.ok(name);
  }
});

test('headers: Authorization, API keys and cookies, in curl, JSON, JSON in a string, PowerShell and a raw request', () => {
  const s = 'plainwordtoken';
  gone(`curl -H "Authorization: Bearer ${s}" https://api.example.com/v1/me`, s, ['curl -H "Authorization: ', 'https://api.example.com/v1/me']);
  gone(`curl -H 'Authorization: Basic dXNlcjpwYXNz' https://api.example.com`, 'dXNlcjpwYXNz', ['https://api.example.com']);
  gone(`curl --header "X-Api-Key: ${s}" https://api.example.com`, s, ['https://api.example.com']);
  gone(`curl -b "x=1" -H "Cookie: sid=${s}; theme=dark" https://example.com`, s, ['https://example.com']);
  gone(`{"headers":{"Authorization":"Bearer ${s}","Accept":"text/html"}}`, s, ['"Accept":"text/html"']);
  gone(`{\\"headers\\":{\\"Authorization\\":\\"Bearer ${s}\\",\\"Accept\\":\\"text/html\\"}}`, s, ['\\"Accept\\":\\"text/html\\"']);
  gone(`Invoke-RestMethod -Headers @{ Authorization = "Bearer ${s}" } -Uri https://api.example.com`, s, ['-Uri https://api.example.com']);
  gone(`GET /me HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: token ${s}\r\nAccept: */*`, s, ['Host: api.example.com', 'Accept: */*']);
  gone(`Set-Cookie: session=${s}; Path=/; HttpOnly\nnext line`, s, ['next line']);
  gone(`curl \\\n  -H \\\n  "Authorization: Bearer ${s}" \\\n  https://api.example.com`, s, ['https://api.example.com']);
  gone(`the header is Bearer ${R}`, R);
  gone(`{"command":"curl -H \\"Authorization: Bearer ${s}\\" https://api.example.com"}`, s, ['\\" https://api.example.com"}']);
  gone(`curl -H "authorization:bearer ${s}`, s);
  gone(`Proxy-Authorization: Digest username="demo", response="${s}"\nAccept: x`, s, ['Accept: x']);
  gone(`curl -H "Authorization: Digest username=\\"demo\\", response=\\"${s}\\"" https://api.example.com`, s, ['" https://api.example.com']);
  gone(`{"raw":"GET /me\\r\\nAuthorization: Bearer ${s}\\r\\nAccept: x"}`, s, ['Accept: x"}']);
});

test('links: the password before the host, tokens in the query, a token as the user', () => {
  gone('psql postgres://admin:hunter-two@db.example.com:5432/app', 'hunter-two', ['postgres://admin:', '@db.example.com:5432/app']);
  gone('mongodb+srv://app:p@ss-word@cluster.example.net/x?retryWrites=true', 'p@ss-word', ['@cluster.example.net/x?retryWrites=true']);
  gone('redis://:pa/ss#word@cache.example.com:6379', 'pa/ss#word', ['@cache.example.com:6379']);
  gone(`git clone https://${R}@git.example.com/a/b.git`, R, ['@git.example.com/a/b.git']);
  gone('https://api.example.com/cb?state=1&access_token=plainwordtoken&lang=he#top', 'plainwordtoken', ['state=1', '&lang=he#top']);
  gone('https://bucket.example.com/f?X-Amz-Credential=abcdefgh&X-Amz-Signature=0011aabbccddeeff', '0011aabbccddeeff', ['https://bucket.example.com/f']);
  gone('open https://maps.example.com/js?key=plainwordkey&v=3', 'plainwordkey', ['&v=3']);
  gone('https://app.example.com/reset?code=483920&x=1', '483920', ['&x=1']);
  stays('http://localhost:3000/a@b and https://user@example.com/x and https://example.com/a?page=2&sort=name');
});

test('assignments: shell, .env, PowerShell, setx, YAML, TOML, npmrc, connection strings', () => {
  const s = 'correcthorse';
  gone(`export OPENAI_API_KEY=${s} && node run.js`, s, ['export OPENAI_API_KEY=', 'node run.js']);
  gone(`DB_PASSWORD='${s} battery'\nDB_HOST=localhost`, `${s} battery`, ['DB_HOST=localhost']);
  gone('PASSWORD=ab;cd,ef&gh npm start', 'ab;cd,ef&gh', ['npm start']);
  gone(`$env:GITHUB_TOKEN = "${s}"; gh pr list`, s, ['gh pr list']);
  gone(`$env:GITHUB_TOKEN='${s}'`, s);
  gone(`setx MY_SECRET ${s}`, s, ['setx MY_SECRET ']);
  gone(`[Environment]::SetEnvironmentVariable('MY_TOKEN','${s}','User')`, s, ["'User')"]);
  gone(`password: ${s}\nuser: demo`, s, ['user: demo']);
  gone(`client_secret = "${s}"`, s);
  gone(`//registry.example.com/:_authToken=${s}`, s, ['//registry.example.com/:_authToken=']);
  gone(`Server=db.example.com;User Id=demo;Password=${s};Encrypt=true`, s, ['Server=db.example.com;User Id=demo;']);
  gone(`AccountName=demo;AccountKey=${s}==`, s, ['AccountName=demo;']);
  gone(`dbPassword = '${s}'`, s);
  gone(`echo "PGPASSWORD=${s}" >> .env`, s, ['>> .env']);
  gone(`TOKEN=${s}`, s);
  gone('PIN_PASSCODE=4821', '4821'.padEnd(4), []);
});

test('JSON, JSON inside a string, and a value with an escaped quote in it', () => {
  gone('{"user":"demo","password":"hunter-two","port":5432}', 'hunter-two', ['"user":"demo"', '"port":5432']);
  gone('{"password":"hun\\"ter-two","port":5432}', 'ter-two', ['"port":5432']);
  gone('"{\\"token\\":\\"hunter-two\\",\\"id\\":7}"', 'hunter-two', ['\\"id\\":7']);
  gone('"{\\\\\\"token\\\\\\":\\\\\\"hunter-two\\\\\\",\\\\\\"id\\\\\\":7}"', 'hunter-two', ['id']);
  gone("{'secret': 'hunter-two', 'n': 1}", 'hunter-two', ["'n': 1"]);
  gone('{"refresh_token" : "hunter-two"', 'hunter-two');
  gone('{"apiKey":"never closed and cut off he', 'never closed and cut off he');
});

test('command-line switches: long, short, with =, over a line break, quotes that are glued together', () => {
  gone('deploy --token hunter-two --region eu', 'hunter-two', ['deploy --token ', ' --region eu']);
  gone('deploy --api-key=hunter-two --region eu', 'hunter-two', ['--region eu']);
  gone('deploy --password "two words" --yes', 'two words', ['--yes']);
  gone('deploy --password \\\n  hunter-two --yes', 'hunter-two', ['--yes']);
  gone(`login --password 'it'"'"'s-hunter' --yes`, 's-hunter', ['--yes']);
  gone('New-Thing -Password hunter-two -Name x', 'hunter-two', ['-Name x']);
  gone('ConvertTo-SecureString "hunter-two" -AsPlainText -Force', 'hunter-two', ['-AsPlainText -Force']);
  gone('curl -u demo:hunter-two https://example.com', 'hunter-two', ['curl -u demo:', 'https://example.com']);
  gone('curl --user "demo:two words" https://example.com', 'two words', ['https://example.com']);
  gone('sshpass -p hunter-two ssh demo@host.example.com', 'hunter-two', ['ssh demo@host.example.com']);
  gone('docker login -u demo -p hunter-two registry.example.com', 'hunter-two', ['registry.example.com']);
  gone('mysql -u root -phunter-two shop', 'hunter-two', ['shop']);
  gone('kubectl create secret generic x --from-literal=password=hunter-two', 'hunter-two', ['kubectl create secret generic x']);
  stays('docker login --password-stdin registry.example.com');
  stays('docker run -u 1000:1000 -v data:/data image');
  stays('tool --token-file ./secrets/file.txt --verbose');
});

test('private keys, whole or cut off, also with escaped line breaks', () => {
  const head = `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----`;
  const end = `-----END OPENSSH ${'PRIVATE'} KEY-----`;
  // the second line does not look like a key: only its place says what it is
  const body = ['b3BlbnNzaC1rZXktdjEAAAAA', 'onlysmalllettersinthisline'];
  for (const line of body) {
    gone(`cat > id <<EOF\n${head}\n${body.join('\n')}\n${end}\nEOF`, line, ['cat > id', 'EOF']);
    gone(`{"key":"${head}\\n${body.join('\\n')}\\n${end}\\n"}`, line);
    gone(`${head}\n${body.join('\n')}`, line);
  }
});

test('sentences in both languages', () => {
  gone('the password is hunter2, use it', 'hunter2', ['use it']);
  gone('Password: hunter-two\nthen log in', 'hunter-two', ['then log in']);
  gone('הסיסמה היא hunter2 תיכנס', 'hunter2', ['תיכנס']);
  gone('סיסמה: hunter-two', 'hunter-two');
  gone('סיסמת המנהל: hunter-two', 'hunter-two');
  gone('הטוקן: plainword', 'plainword');
  gone('here is the API key: 0011aabbccddeeff, keep it', '0011aabbccddeeff', ['keep it']);
  gone('the secret key is hunter-two, keep it', 'hunter-two', ['keep it']);
  gone('verification code: 483920', '483920');
  stays('the password is wrong, reset it');
  stays('הסיסמה לא עובדת, צריך לאפס אותה');
});

test('a long random text without any name is taken for a key', () => {
  gone(`call it with ${R}`, R);
  gone(`echo ${R}${R}== | base64 -d`, `${R}${R}`, ['| base64 -d']);
});

test('what a brief needs stays as it is', () => {
  for (const s of [
    `git checkout ${HEX40}`,
    `git show ${HEX40.slice(0, 7)} --stat`,
    'claude --resume 11111111-2222-4333-8444-555555555555',
    'sha256 ' + 'ab12cd34'.repeat(8),
    ['C:', 'Users', 'demo', '.claude', 'projects', ['C-', 'Users', 'demo', 'Desktop', 'My', 'App2'].join('-'), '11111111-2222-4333-8444-555555555555.jsonl'].join('\\'),
    'src/components/MyComponent2/VeryLongFileNameForTheSettingsPanel3.tsx',
    'createUserWithEmailAndPassword2(auth, email)',
    'max_tokens: 4096, input_tokens: 120000, output_tokens = 512',
    'interface Login { token: string; password?: string | null; apiKey: number }',
    'const token = await getToken(); const apiKey = process.env.API_KEY;',
    'const token = response.data.token;',
    'fetch(url, { headers: { Authorization: `Bearer ${token}` } })',
    'curl -H "Authorization: Bearer $TOKEN" https://api.example.com',
    'echo %API_KEY% ${SECRET} {{ secrets.TOKEN }}',
    'PASSWORD=$(cat file) && API_KEY=${KEY}',
    'fix the token refresh in the login page, the secret manager is fine',
    'npm run test -- --grep "password reset"',
    'token_count: 12, tokenizer = "gpt", passwordField = "x"',
    'PWD=/home/demo/work && cd "$PWD"',
    'the answer has the status code: 500, and the product key: change its color',
  ]) stays(s);
});

test('names: what counts as the name of a secret', () => {
  for (const n of ['password', 'DB_PASSWORD', 'dbPass', 'accessToken', 'OPENAI_API_KEY', 'client-secret', 'x-api-key', '_authToken', 'PGPASSWORD', 'AWS_SECRET_ACCESS_KEY', 'privateKey', 'Cookie']) assert.ok(isSecretName(n), n);
  for (const n of ['user', 'key', 'monkey', 'keyboard', 'token_count', 'tokenizer', 'password-stdin', 'token_url', 'passwordField', 'compass', 'tokenType', 'secretName', 'author', 'id']) assert.ok(!isSecretName(n), n);
});

test('a very long text is read in one go, without going back again and again', () => {
  const started = performance.now();
  for (const piece of ['a', 'token=', '"', '\\"', 'password ', 'https://a:', 'eyJ', '-u a:', 'A1b2-', '-----BEGIN ']) maskSecrets(piece.repeat(Math.ceil(200_000 / piece.length)));
  const ms = performance.now() - started;
  assert.ok(ms < 6000, `10 x 200,000 signs took ${Math.round(ms)} ms`);
});
