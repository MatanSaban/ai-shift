// The forms in which people, assistants, files and commands write a secret, one line each, and ordinary text that looks
// much the same. Everything is invented; what has the shape of a real service's key is put together here, so that no
// file of the project holds a text of that shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MASK, maskSecrets } from '../../../src/engine/handoff/mask.ts';

const P = 'Hunter2-Violet'; // a password somebody made up
const LOW = 'correcthorse9'; // small letters and a digit
const PLAIN = 'letmein'; // a plain word
const HEX32 = '9f86d081884c7d659a2feaa0c55ad015';
const HEX64 = `${HEX32}a3bf4f1b2b0b822cd15d6c15b0f00a08`;
const B62 = 'q7RkZ2mXw9LtB4vNs8YdJ3cH'; // letters and digits at random

type Form = [text: string, secret: string];

/** Nothing of the secret is left, and masking again changes nothing. */
function gone(forms: Form[]): void {
  for (const [text, secret] of forms) {
    assert.ok(text.includes(secret), `the sample holds the secret: ${text}`);
    const out = maskSecrets(text);
    assert.ok(out.includes(MASK) && !out.includes(secret), `still there: ${out}`);
    for (let i = 0; i + 6 <= secret.length; i += 3) assert.ok(!out.includes(secret.slice(i, i + 6)), `a part is still there (${secret.slice(i, i + 6)}): ${out}`);
    assert.equal(maskSecrets(out), out, `masking twice is masking once: ${text}`);
  }
}
function stays(texts: string[]): void {
  for (const text of texts) assert.equal(maskSecrets(text), text);
}

test('the plain forms', () => gone([
  [`Password: ${P}`, P], [`password=${P}`, P], [`{"password": "${P}"}`, P], [`tool --password ${P}`, P], [`the password is ${P}`, P],
]));

test('Markdown, the way assistants write: marks around the name, around the sign and around the value', () => gone([
  [`**Password:** ${P}`, P], [`**Password:** \`${P}\``, P], [`**Password**: ${P}`, P], [`**Password**: \`${P}\``, P], [`- **Password**: \`${P}\``, P],
  [`\`Password\`: \`${P}\``, P], [`*password*: ${P}`, P], [`__Password:__ ${P}`, P], [`Password: **${P}**`, P], [`Log in with the password \`${P}\` on the staging site`, P],
  [`use password "${P}"`, P], [`Login: admin / ${P}`, P], [`credentials: admin / ${P}`, P],
  [`**DB password:** ${P}`, P], [`**Admin password**: ${PLAIN}`, PLAIN], [`**API Key:** ${B62}`, B62], [`***Password***: ***${P}***`, P], ['**Password:** **two words**', 'two words'],
  [`**\`Password:\`** ${P}`, P], [`~~Password~~: ${P}`, P], [`* Password: **${PLAIN}**`, PLAIN], [`**Password: ${P}**`, P], [`**User:** bob, **Password:** ${PLAIN}, **Port:** 5432`, PLAIN],
  [`Password: *\`${PLAIN}\`*`, PLAIN], [`the password is **${P}**`, P], [`the password is \`${PLAIN}\``, PLAIN], [`**Password** (staging): ${P}`, P], ['**Password** Hunter2031', 'Hunter2031'],
  [`Login: \`admin\` / \`${P}\``, P], [`Login: admin:${P}`, P], [`Login: bob@example.com / ${P}`, P], [`Username/password: bob / ${P}`, P],
]));

test('tables: the name in front of the value, and the name in the first row', () => {
  const users = `| User | Password | Note |\n|---|---|---|\n| admin | ${P} | x |\n| bob | \`${LOW}\` | y |`;
  gone([
    [`| DB_PASSWORD | ${P} |`, P], [`| Password | \`${P}\` |`, P], [`> | Password | ${P} |`, P], [`| **DB password** | ${P} |`, P], [`| Password (staging) | ${P} |`, P],
    [users, P], [users, LOW], [`User | API key\n--- | ---\nbob | ${B62}\n`, B62], [` user | password \n------+----------\n bob  | ${P}\n(1 row)`, P],
    [`| סיסמה | ${P} |`, P], [`| שם | סיסמה |\n|:--|--:|\n| דנה | ${P} |`, P],
  ]);
  assert.equal(maskSecrets(users), `| User | Password | Note |\n|---|---|---|\n| admin | ${MASK} | x |\n| bob | \`${MASK}\` | y |`);
});

test('Hebrew', () => gone([
  [`**סיסמה:** ${P}`, P], [`סיסמה: ${P}`, P], [`הסיסמה שלי ${P}`, P], [`קוד הגישה: ${P}`, P],
  [`הסיסמה \`${P}\` עובדת`, P], [`הסיסמה החדשה ${P} עובדת`, P], [`הסיסמה לאתר היא ${PLAIN}`, PLAIN], [`סיסמא: ${PLAIN}`, PLAIN], [`ססמה: ${PLAIN}`, PLAIN], [`הסיסמאות: ${P}`, P],
  [`הסיסמה של המנהל: ${PLAIN}`, PLAIN], ['קוד האימות: 482913', '482913'], ['קוד חד-פעמי: 482913', '482913'], [`מפתח ה-API: ${B62}`, B62], [`פרטי התחברות: admin / ${P}`, P],
  [`שם משתמש וסיסמה: bob / ${P}`, P], [`הסיסמה: **${PLAIN}**`, PLAIN], [`סיסמה - ${P}`, P], [`הטוקן שלי הוא ${B62}`, B62],
]));

test('copied from a page or a chat: other blanks in front of the value, signs that nobody sees around it', () => {
  for (const blank of ['\u00a0', '\u202f', '\u2009', '\u3000']) gone([[`Password:${blank}${P}`, P], [`**Password:**${blank}${P}`, P], [`סיסמה:${blank}${P}`, P], [`הסיסמה היא${blank}${P}`, P], [`the password is${blank}${P}`, P], [`| Password |${blank}${P}${blank}|`, P]]);
  for (const sign of ['\u200b', '\u200e', '\u200f', '\u202a', '\u2067', '\ufeff']) gone([[`Password: ${sign}${P}${sign}`, P], [`סיסמה: ${sign}${P}${sign} וזהו`, P], [`הסיסמה היא ${sign}${P}`, P], [`Password${sign}: ${P}`, P], [`| Password | ${sign}${P} |`, P]]);
});

test('files of settings: XML, name and value as two fields, blocks in YAML, .pgpass, .netrc', () => gone([
  [`<password>${P}</password>`, P], [`<add key="DbPassword" value="${P}" />`, P], [`<property name="password" value="${P}"/>`, P],
  [`- name: DB_PASSWORD\n  value: ${P}`, P], [`password: |\n  ${P}`, P], [`password: >-\n  ${P}`, P], [`{"name":"DB_PASSWORD","value":"${P}"}`, P], [`[{"key":"API_TOKEN","value":"${P}"}]`, P],
  [`db.example.com:5432:app:admin:${P}`, P], [`machine api.example.com login bob password ${P}`, P],
  [`<db:password>${PLAIN}</db:password>`, PLAIN], ['<password>two words</password>', 'two words'], [`<password>\n    ${PLAIN}\n  </password>`, PLAIN], [`<password><![CDATA[${P}]]></password>`, P],
  [`<setting name="DbPassword" serializeAs="String"><value>${P}</value></setting>`, P], [`<string name="api_key">${B62}</string>`, B62], [`<key>Password</key>\n\t<string>${P}</string>`, P],
  [`<td>Password</td><td>${P}</td>`, P], [`<b>Password:</b> ${P}<br>`, P], [`<input type="password" name="p" value="${P}">`, P], [`<input value="${P}" type="password">`, P],
  [`{ name: 'DB_PASSWORD', value: '${LOW}' }`, LOW], [`{"value":"${P}","key":"API_SECRET"}`, P], [`{"type":"encrypted","value":"${P}","target":["production"],"key":"DB_PASSWORD"}`, P],
  [`{\\"name\\":\\"DB_PASSWORD\\",\\"value\\":\\"${P}\\"}`, P], [`- name: DB_PASSWORD\n  type: secret\n  value: "${LOW}"`, LOW], [`variable "db_password" {\n  type    = string\n  default = "${LOW}"\n}`, LOW],
  [`password: |\n  first line\n  ${P}\nuser: bob`, P], [`password: >-\n  ${PLAIN}\nuser: bob`, PLAIN], [`  - password: |\n      ${PLAIN}\n    user: bob`, PLAIN], [`password: |\n${'  first line\n'.repeat(300)}  ${P}\nuser: bob`, P],
  [`machine api.example.com\n  login bob\n  password ${PLAIN}`, PLAIN], [`default login bob password ${PLAIN}`, PLAIN],
  [`localhost:5432:app:admin:${P}`, P], [`*:*:*:admin:${P}`, P], [`db:5432:app:admin:${P}`, P],
]));

test('names that end in _KEY, _PW or _PIN, and the ones that say it plainly', () => gone([
  [`RESEND_KEY=${LOW}`, LOW], [`OPENAI_KEY=${LOW}`, LOW], [`STRIPE_KEY=${LOW}`, LOW], [`ENCRYPTION_KEY=${HEX64}`, HEX64], [`SUPABASE_SERVICE_ROLE_KEY=${LOW}`, LOW],
  ['APP_KEY=base64:mV0dGVzdHRlc3R0ZXN0dGVzdHRlc3R0ZXN0dGVzdA==', 'mV0dGVzdHRlc3R0ZXN0dGVzdHRlc3R0ZXN0dGVzdA'], [`SECRET_KEY_BASE=${HEX64}`, HEX64], [`ALGOLIA_ADMIN_KEY=${HEX32}`, HEX32],
  [`DB_PW=${P}`, P], [`DB_PASS=${P}`, P], [`MYSQL_ROOT_PASSWORD=${P}`, P], [`NEXTAUTH_SECRET=${P}`, P], [`CRON_SECRET=${PLAIN}`, PLAIN], ['PIN=482913', '482913'], ['CARD_PIN=482913', '482913'],
  [`aws_secret_access_key = ${B62}/${B62}`, B62], [`SENTRY_DSN=https://${HEX32}@o1.ingest.example.com/2`, HEX32],
  [`STRIPE_KEY: "${B62}"`, B62], [`stripeKey: "${HEX32}"`, HEX32], [`x-master-key: ${HEX32}`, HEX32], ['PIN: 4821', '4821'], [`pw: ${P}`, P], [`WIFI_PSK=${P}`, P], ['PIN code: 4821', '4821'], ['SMS code: 482913', '482913'],
]));

test('commands', () => gone([
  [`net user bob ${P} /add`, P], [`net user "Dana Demo" ${P}`, P], [`net user bob ${PLAIN}`, PLAIN], [`net use Z: \\\\srv\\share ${P} /user:bob`, P], [`net use \\\\srv\\share ${PLAIN} /user:bob`, PLAIN], [`cmdkey /add:srv /user:bob /pass:${P}`, P],
  [`psexec \\\\srv -u bob -p ${P} cmd`, P], [`sqlcmd -S srv -U sa -P ${P}`, P], [`sqlcmd -S srv ^\n  -U sa -P ${P}`, P], [`mongodump -u admin -p ${P}`, P], [`mongosh --username a --password ${P}`, P],
  [`mysql -u root -p${P} db`, P], [`mysql -u root --password=${P}`, P], [`PGPASSWORD=${P} psql -h x`, P],
  [`curl -u bob:${P} https://x.example.com`, P], [`curl -ubob:${P} https://x.example.com`, P], [`curl -sSu bob:${P} https://x.example.com`, P], [`curl -s \\\n  -ubob:${P} \\\n  https://x.example.com`, P],
  [`http -a bob:${P} https://x.example.com`, P], [`wget --http-password=${P} https://x`, P], [`curl -H "X-Api-Key: ${LOW}" https://x`, LOW], [`curl -H "Authorization: Bearer ${LOW}" https://x`, LOW],
  [`curl -H 'Authorization: ${LOW}' https://x`, LOW], [`curl -H "apikey: ${LOW}" https://x`, LOW], [`curl -d '{"username":"bob","password":"${P}"}' https://x`, P], [`curl -d "username=bob&password=${P}" https://x`, P],
  [`echo ${P} | docker login -u bob --password-stdin`, P], [`docker login -u bob -p ${P}`, P], [`docker login -u bob --password-stdin <<< "${P}"`, P],
  [`gh secret set DEPLOY --body ${LOW}`, LOW], [`gh secret set DEPLOY -b"${LOW}"`, LOW], [`gh secret set DB --body="${P}"`, P], [`echo -n ${PLAIN} | gh secret set DB`, PLAIN], [`"${P}" | gh secret set DB`, P],
  [`heroku config:set API_KEY=${LOW}`, LOW], [`heroku config:set MAIL_KEY=${LOW}`, LOW], [`printf "${LOW}" | vercel env add API_TOKEN production`, LOW], [`fly secrets set DB=${P} CACHE=${PLAIN}`, PLAIN],
  [`sshpass -p '${P}' ssh bob@srv`, P], [`sshpass -p${P} ssh bob@srv`, P], [`plink -ssh bob@srv -pw ${P}`, P], [`winscp sftp://bob:${P}@srv/`, P], [`echo ${P} | sudo -S apt update`, P],
  [`openssl enc -aes-256-cbc -pass pass:${P}`, P], [`openssl rsa -passin pass:${P}`, P], [`keytool -storepass ${P} -list`, P], [`signtool sign /f a.pfx /p ${P} a.exe`, P], [`xfreerdp /v:srv /u:bob /p:${P}`, P],
  [`smbclient //srv/x -U bob%${P}`, P], [`smbclient //srv/x --user=bob%${P}`, P], [`7z a -p${P} a.7z dir`, P], [`ldapsearch -D cn=a -w ${P}`, P], [`htpasswd -b .htpasswd bob ${P}`, P], [`htpasswd -nb bob ${P}`, P],
  [`redis-cli -a ${P} ping`, P], [`redis-cli -h srv -p 6379 -a ${P} ping`, P], [`export GITHUB_TOKEN=${LOW}`, LOW], [`set API_KEY=${LOW}`, LOW], [`$env:API_KEY = "${LOW}"`, LOW], [`setx API_KEY ${LOW}`, LOW],
  [`npm config set //registry.example.com/:_authToken ${LOW}`, LOW], [`//registry.example.com/:_authToken=${LOW}`, LOW], [`_password=${LOW}`, LOW], [`aws configure set aws_secret_access_key ${B62}/${B62}`, B62],
  [`dotnet user-secrets set "Db:Password" "${LOW}"`, LOW], [`git config --global demo.token ${B62}`, B62], [`az keyvault secret set --vault-name demo --name DbPassword --value ${P}`, P],
  [`Set-ItemProperty -Path HKCU:\\x -Name "Password" -Value "${P}"`, P], [`"args": ["--password", "${LOW}"]`, LOW],
  [`CREATE USER 'bob'@'%' IDENTIFIED BY '${P}';`, P], [`ALTER USER bob IDENTIFIED WITH caching_sha2_password BY "${PLAIN}"`, PLAIN], [`GRANT ALL ON *.* TO 'bob'@'%' IDENTIFIED BY PASSWORD '${LOW}'`, LOW],
  [`az keyvault secret set --vault-name demo -n conn --value ${P}`, P], [`aws ssm put-parameter --name /demo/conn --value "${P}" --type SecureString`, P], [`aws ssm put-parameter \\\n  --name /demo/conn \\\n  --value=${LOW}`, LOW],
  [`ssh-keygen -t ed25519 -f id -N '${P}'`, P], [`netsh wlan set hostednetwork mode=allow ssid=demo key=${LOW}`, LOW], [`vault login ${LOW}`, LOW],
  [`config set --global --location user demo.token ${LOW}`, LOW], [`git config --global --add demo.token ${LOW}`, LOW], [`htpasswd -c -B -b .htpasswd bob ${P}`, P],
]));

test('links that carry a sign-in, and links that are one', () => gone([
  [`git remote set-url origin https://${B62}@example.com/x.git`, B62], [`git clone https://x-access-token:${B62}@example.com/a/b`, B62], [`mongodb+srv://bob:${P}@cluster.example.net/db`, P], [`redis://:${P}@srv:6379`, P],
  [`https://maps.example.com/a?key=${LOW}`, LOW], [`https://x.example.com/a?access_token=${LOW}`, LOW], [`https://x.example.com/a#token=${LOW}`, LOW], ['https://x.blob.example.net/a?sv=2024&sig=abc%2Bdef%3D', 'abc%2Bdef%3D'],
  ['https://hooks.slack.com/services/T000/B000/abcdefghijkl', 'abcdefghijkl'], [`https://discord.com/api/webhooks/123456789012345678/${B62}`, B62],
  [`https://x.webhook.office.com/webhookb2/${HEX32}/IncomingWebhook/${HEX32}/1`, HEX32], ['https://hooks.zapier.com/hooks/catch/123456/abcdef7/', 'abcdef7'], ['https://hook.eu1.make.com/abcdefghijklmnopqrstuvwxyz', 'abcdefghijklmnopqrstuvwxyz'],
  [`https://api.telegram.org/bot123456789:${B62}abcdefghijk/getMe`, B62], ['https://app.example.com/reset/4f9c1a7be2', '4f9c1a7be2'], ['https://app.example.com/auth/verify-email/4f9c1a7be2?lang=he', '4f9c1a7be2'],
  ['https://demo.example.com/webhook/77777777-cccc-4ccc-8ccc-000000000007', '77777777-cccc'],
]));

test('shapes without a name', () => gone([
  [`sb_${'secret'}_abcdefghijklmnopqrstuv_wxyz1234`, 'abcdefghijklmnopqrstuv_wxyz1234'], [`re${'_'}9aBcDeFg_HiJkLmNoPqRsTuVwXyZ12345`, '9aBcDeFg_HiJkLmNoPqRsTuVwXyZ12345'],
  [`sk-${'ant-api03'}-abcdefghijklmnop`, 'abcdefghijklmnop'], [`gh${'p'}_abcdefghijklmnopqrstuvwxyz0123456789`, 'abcdefghijklmnopqrstuvwxyz0123456789'],
  [`-----BEGIN RSA ${'PRIVATE'} KEY-----\\nMIIEow\\n-----END RSA ${'PRIVATE'} KEY-----`, 'MIIEow'], [`PrivateKey = ${B62}abcdefghijklmnopq=`, B62],
]));

test('code', () => gone([
  [`createClient("https://x.example.co", "${B62}")`, B62], [`{ apiKey: "${LOW}" }`, LOW], [`await login("bob", "${P}")`, P], [`await page.fill('#password', '${P}')`, P], [`await page.getByLabel('Password').fill('${P}')`, P],
  [`await page.fill('input[name="password"]', '${LOW}')`, LOW], [`cy.get('[name=password]').type('${PLAIN}')`, PLAIN], [`driver.findElement(By.id("password")).sendKeys("${PLAIN}")`, PLAIN],
  [`page.getByRole('textbox', { name: 'Password' }).fill('${PLAIN}')`, PLAIN], [`headers.set('X-Api-Key', '${B62}')`, B62], [`user.type(screen.getByLabelText(/password/i), '${P}')`, P],
  [`const pw = process.env.DB_PASSWORD || '${PLAIN}';`, PLAIN], [`password: process.env.DB_PASSWORD ?? "${P}",`, P], [`process.env["DB_PASSWORD"] || "${LOW}"`, LOW], [`secret: import.meta.env.VITE_SECRET || '${LOW}'`, LOW],
]));

test('a password with a bracket, a quote, "|", "<" or ">" in it goes to its end', () => {
  for (const x of ['Hunter2(Violet9', 'Hunter2((Violet)9', "Hunter2'Violet9", 'Hunter2"Violet9', 'Hunter2|Violet9', 'Hunter2<Violet9', 'Hunter2>Violet9', 'Hunter2`Violet9']) {
    gone([[`DB_PASSWORD=${x}`, x], [`DB_PASSWORD=${x} npm start`, x], [`password: ${x}\nport: 22`, x], [`(user: bob, password: ${x})`, x], [`**Password:** ${x}`, x], [`the password is ${x}.`, x], [`set the password to ${x} please`, x]]);
  }
  gone([['DB_PASSWORD="Hunter2(Violet9"', 'Hunter2(Violet9'], ['{"password":"Hunter2(Violet9","port":22}', 'Hunter2(Violet9'], ['{"password": ")Hunter2-Violet"}', ')Hunter2-Violet'], [`Dana's password: ')Hunter2-Violet'`, ')Hunter2-Violet']]);
  assert.equal(maskSecrets('(user: bob, password: Hunter2(Violet9)'), `(user: bob, password: ${MASK})`);
  assert.equal(maskSecrets('DB_PASSWORD=Hunter2|Violet9 npm start'), `DB_PASSWORD=${MASK} npm start`);
  // behind such a sign a text of its own can begin: a tag, the next command, a type, a file, an ending like "'s", the string of f"..."
  for (const rest of ['</b>text2', '<br>Port2', '|python3 run.py', '|base64', '|user2=bob', '>out2.txt', "'s", '`']) assert.equal(maskSecrets(`Token: ${LOW}8f3k${rest}`), `Token: ${MASK}${rest}`);
  assert.equal(maskSecrets('token = f"user-{name}"'), `token = ${MASK}"user-{name}"`);
});

test('the words that open a wallet', () => {
  const words = 'abandon ability able about above absent';
  gone([[`MNEMONIC="${words}"`, words], [`MNEMONIC=${words}\nPORT=3000`, words], [`"mnemonic": "${words}",`, words], [`WALLET_SEED_PHRASE='${words}'`, words], [`recoveryPhrase: \`${words}\``, words], [`{"env":"MNEMONIC=\\"${words}\\""}`, words]]);
});

test('sentences', () => gone([
  [`password for bob: ${P}`, P], [`my password is: ${P}`, P], [`pass: ${P}`, P], [`user/pass: bob/${P}`, P], [`Password - ${P}`, P], [`password -> ${P}`, P], ['your verification code is 482913', '482913'], ['verification code: 482913', '482913'],
  [`the password for the shop is ${P}`, P], [`password for https://shop.example.com: ${P}`, P], [`my password (${P})`, P], ['user bob password Hunter2031', 'Hunter2031'], [`log in with bob and password "${LOW}"`, LOW],
]));

test('sentences that give a secret a new value', () => {
  for (const x of [P, LOW, 'Hunter2(Violet9', 'Hunter#Violet']) {
    gone([
      [`set the password to ${x}`, x], [`Please change the admin password to ${x} and deploy`, x], [`I changed the password to ${x}, it works`, x], [`reset the DB password to \`${x}\``, x], [`Updated password to: ${x}`, x], [`switch the password to **${x}**.`, x],
      [`set DB_PASSWORD to ${x}`, x], [`set \`DB_PASSWORD\` to \`${x}\``, x], [`Change Dana's password to "${x}"`, x], [`the password should be ${x}`, x], [`The new password will be ${x}.`, x], [`passwords must be '${x}' everywhere`, x],
      [`תשנה את הסיסמה ל-${x}`, x], [`שיניתי את הסיסמה ל-${x}, עובד`, x], [`לשנות את סיסמת האדמין ל ${x}`, x], [`עדכנתי את הסיסמה של admin ל-${x}`, x], [`תחליף סיסמה ל־${x}`, x], [`הסיסמה צריכה להיות ${x}`, x], [`הסיסמה של admin תהיה ${x}`, x], [`תשנה את ה-password ל-${x}`, x],
    ]);
  }
  gone([['set the PIN to 4821', '4821'], [`rotate the API key to ${B62}`, B62], [`the token should be ${B62}`, B62], [`הטוקן צריך להיות ${B62}`, B62]]);
  // "to X:" names the place, and the value stands behind it
  assert.equal(maskSecrets(`תעדכן את הסיסמה ל-staging2: ${PLAIN}`), `תעדכן את הסיסמה ל-staging2: ${MASK}`);
});

test('a label, and the value alone on the line below it or in a code block', () => {
  for (const x of [P, LOW, 'Hunter2(Violet9']) {
    gone([
      [`Password:\n${x}`, x], [`Password:  \r\n${x}\r\nPort: 22`, x], [`**Password:**\n${x}`, x], [`**Password**:\n\`${x}\``, x], [`The password:\n\n${x}`, x], [`Password (staging):\n${x}`, x], [`password for bob:\n"${x}"`, x],
      [`The password for the shop:\n\n\`\`\`\n${x}\n\`\`\`\nIt works.`, x], [`The password:\n\`\`\`text\n${x}\n\`\`\``, x], [`- Password:\n${x}`, x], [`> Password:\n${x}`, x],
    ]);
  }
  for (const x of [P, 'Hunter2031', 'Hunter2(Violet9']) gone([[`## Password\n\n${x}\n`, x], [`Username\nbob\nPassword\n${x}\n`, x], [`**DB password**\n\n\`\`\`\n${x}\n\`\`\``, x]]);
  gone([[`API key:\n${B62}`, B62], [`Token\n${B62}`, B62], ['PIN:\n4821', '4821']]);
});

test('"pass" alone is also the word of a test run: only a value that looks odd goes', () => {
  gone([[`pass: ${P}`, P], ['pass=abc123', 'abc123'], [`pass: ${LOW}`, LOW], ['"pass": "Hunter#Violet"', 'Hunter#Violet'], [`DB_PASS=${PLAIN}`, PLAIN], [`tool --pass ${PLAIN}`, PLAIN], [`cmdkey /add:srv /user:bob /pass:${PLAIN}x9`, `${PLAIN}x9`]]);
  stays(['pass: 12, fail: 0', 'Tests: 825 pass: 825 fail: 0', 'pass: 100%', 'first pass: done', 'second pass: 3 findings', 'pass: 7/8', 'pass: 825/825(100%)', 'PASS: src/a2.test.ts', 'pass: 14ms', 'Pass: ok', 'pass=1', '{ pass: 3, fail: 2 }', 'pass: v1.2.3', '| test | pass |\n|---|---|\n| login2 | 12/14 |']);
});

test('what still gets through of these forms, and why', () => {
  stays([
    // for most servers a short name before the "@" is a user, and some want one there; 16 signs or more are taken for a token
    'https://tok12345@example.com/x',
    // hex digits without any name: a commit, a checksum and an id look the same, and a brief needs those
    HEX32, HEX64,
    // "key" alone names a field, a row, a button; the rule for long random text still finds what looks like one
    `const key = "${LOW}"`,
    // below a label without a ":" often stands the next one: a word with one or two digits behind it ("address2")
    `## Password\n\n${LOW}\n`,
    // a plain word behind "pass" is as often the state of a test
    `pass: ${PLAIN}`,
    // a call whose bracket closes: code does the same with a real one, `hash(pw1)`
    'DB_PASSWORD=Hunter2(Violet)',
  ]);
  gone([[`https://${B62}@example.com/x`, B62], [`const key = "${B62}"`, B62]]);
});

test('ordinary text stays: documents', () => stays([
  '**Password reset:** the mail goes out at once', '**Password:** required', '**Password:** The password must have at least 8 characters.', '- **Token**: JWT in a cookie, valid for 15 minutes', '- `token` (string): The API token',
  '- **password** - at least 8 characters', 'the **password** field is empty', '**Tokens:** 4096', '**token**: str', 'With `max_tokens`: 4096 at the most', 'cookies: *(optional)* the cookies of the request', 'If a cookie is present, it is used',
  '| password | string | required |', '| token | the token of the user |', '| password |  |', '| Input tokens | 12,345 |', '| max_tokens | 4096 |', '| Tokens | 1.2M |', '| token | JWT |', '| password | varchar(255) | not null |', '| passwordHash | string |',
  '| `apiKey` | `string` | Your key |', '| password_hash | bcrypt |', '| API key | see the dashboard |', '| secret | HS256 |', '| Token lifetime | 15 min |', '| password |  |\n| x2-y | z |', '| Session tokens | `src/engine/tokens.ts:120-131` |', 'see src/auth/password.ts:42 and token.ts:7,19',
  '| Model | Tokens |\n|---|---|\n| claude-opus-5-6 | 120,000 |\n| gpt-6 | 1M |', '| Secret | Where |\n|---|---|\n| CRON_SECRET | Vercel |\n| DB_PASSWORD | `.env.local` |', '| Password | Role |\n|---|---|\n| required | admin |',
  'the token `accessToken` is read from the cookie', 'rename `password` to `passwordHash`', 'the secret `DB_PASSWORD` is set in Vercel', 'the password "field" is empty', 'the token (JWT) expires', 'the password (optional) comes last', 'token - see the docs',
  'the secret -> env mapping', 'fix the token refresh (PROJ-1234)', 'Password reset (#1234)', 'the password reset flow v2 is live', 'the token bucket limits 100 calls', 'passwords for all users: see the vault', 'token in the header: see below',
  'secrets - see .env.local', 'no password (min 8 characters)', 'secret "my-secret" not found', 'the token usage is 85%', 'token ab12cd34ef', 'password: ******** (hidden)', 'tokens: 1,234 in / 567 out', 'you might need to pass `--force` to it',
]));

test('ordinary text stays: Hebrew', () => stays([
  'הסיסמה לא עובדת, צריך לאפס אותה', 'הסיסמה הדו-שלבית', 'הסיסמה נשמרת ב-config.ts', 'הטוקן של GitHub פג', 'הטוקן JWT פג אחרי 15 דקות', '**סיסמה:** חובה', '**סיסמה:** לפחות 8 תווים', 'קוד הגישה לא הגיע', '| סיסמה | חובה |',
  'קוד: 500', 'הטוקן -> העוגיה', 'סיסמה: string', 'הסיסמה (חובה)', 'שדה הסיסמה ריק בגרסה 2.1.3',
]));

test('ordinary text stays: code', () => stays([
  'const token: string | null = null', 'token | null', 'type Token = string | number', 'password: string', 'if (password | other) return', '<Label>Password</Label>\n<Input type="password" value={password} onChange={onChange} />', '<PasswordInput label="Password" />',
  '<password>{password}</password>', '<ForgotPassword>Forgot your password?</ForgotPassword>', "['username', 'password', 'email']", "['token', 'user_id', 'created_at']", 'z.object({ password: z.string().min(8), token: z.string() })', "t('password', 'passwordConfirm')",
  "{ name: 'password', type: 'password', label: 'Password' }", "{ name: 'password', value: password }", "{ name: 'token', value: form.token }", '{"name":"password","type":"string","required":true}', '{"key":"token_limit","value":"4096"}',
  "register('password', { required: true, minLength: 8 })", "expect(res.body).toHaveProperty('token')", "localStorage.getItem('token')", "localStorage.setItem('token', data.token)", "cookies().set('session', value)", "form.append('password', password)",
  ".option('--password <password>', 'The password of the user')", 'type Token =\n  | StringToken\n  | NumberToken;', 'if (token->type == TOKEN_ID) return;', 'login(username, password)', "login('admin', password)", 'if (tokens === 0) return;',
  'const pw = require("playwright");', '#define LED_PIN 13', 'const int CS_PIN = 10;', 'PRIMARY_KEY=id', 'SORT_KEY=createdAt', 'keyPath: "createdAt"', 'primaryKey: ["userId", "createdAt"]', 'CACHE_KEY=users:v2:list', 'STORAGE_KEY = "app.settings.v2"',
  'S3_KEY=uploads/2024/photo-1.png', 'queryKey: ["users", 1]', 'const sortKey = "lastUsedAt";', 'key={`row-${i}`}', 'PARTITION_KEY=tenant#123', 'fieldKey: "address1"', 'publicKey: asn1.BitString;', 'psk: NodeJS.ArrayBufferView;',
]));

test('ordinary text stays: calls, also one that goes on below, and what follows a text in quotes', () => stays([
  'const token = jwt.sign({ userId: 7 }, SECRET, { expiresIn: "15m" })', 'const token = jwt.sign(\n  { userId: 7 },\n  KEY1)', 'const token = getToken()!;', 'const password = hash(pw1, 10)', 'const password = hash(pw1,\n  10)', 'login(user1, password=hash(pw1, 10))',
  'login(user1, password=sha256(pw1, 10))', 'token = make_token(user_id=1, ttl=60)', 'const secret = generate({ length: 32 })', 'const token = await sign({', 'password = Prompt.ask(', 'password = Prompt.ask(\n  "Password1")', "secret = crypt('x', gen_salt('bf'))", `password: "crypt('x', gen_salt('bf'))"`,
  'password: hash(pw1, "a)b")', 'token = foo(a1)[0]', 'secret = b64(x1)+y', '{ password: crypt(pw1, 10) }', '| password | hash(pw1, 10) |', 'token, new_line = token.partition("\\n")', 'password varchar(255) not null', '$(cat password2.txt)',
  'password = getpass("Password: ")\nlogin(user, password)\nx = "abc"', "password = ask('Password: ', { hidden: true })\nlogin(user, password)", "rl.question('Password: ', (pw) => {\n  login(pw);\n});", "# the text is 'Password:'\n    self.push('334 abc1')",
  'password = "$env:DB_PASSWORD"', 'tool --password "$env:DB_PASSWORD"', '$env:API_KEY = "$env:OTHER_KEY"', '"password" => "$config.password"', 'token="$HOME/token"', "process.env.JWT_ALGORITHM || 'HS256'", "process.env.TOKEN_TTL ?? '15m'", "errors.password || 'Required'", "t.password || 'Enter your password'",
  'type T = { token: string|number }', 'export TOKEN=$A|tee x1', '{ label: "File", mnemonic: "F" }', 'mnemonic: "Ctrl+S"', 'mnemonic: the twelve words that the wallet shows once when created', 'const token\nlet x1=2', '<Input\n  password\n  value={x1}\n/>', 'SELECT\n  password\nFROM users2',
]));

test('ordinary text stays: where a password goes, what it has to be like, what stands below the word', () => stays([
  'send the password to dana@example.com', 'I sent the password to staging-2 yesterday', 'save the password to 1Password', 'the password to staging-2 is wrong', 'add the secret to Auth0', 'post the password to #general', 'copy the token to k8s-prod-1', 'Give the password to user2',
  'I changed the port and sent the password to staging-2', 'I set it up and the password to staging-2 works', 'change the password to dana@example.com', 'set the password to null', 'change the password to something longer', 'change the password to a 16-character one', 'set the token to ${TOKEN2}', 'set the token to $TOKEN2',
  'set the token to process.env.TOKEN2', 'set the token to accessToken1', 'set the password to db_password2', 'set the token to getToken(user1)', 'the password should be 12-characters', 'the password must be at least 12 characters', 'the secret must be base64-encoded', 'the secret should be sha256-hashed', 'the token will be refreshed after 15m',
  'the password should be in config2.json', 'the token should be https://x.example.com/a1', "the password is Dana's birthday", "the token is today's date", 'password\naddress2\nphone', 'token\nauth2-proxy', 'Password\nuser2.old', 'secret:\nstage2:\n  host: x', 'Missing secrets:\nAUTH0_SECRET\nR2_TOKEN', 'The secrets:\nDB_HOST=db1.example\nDB_PORT=5432',
  'Password:\nbob@server1:~$ ls -la', 'Password:\n\nLast login: Fri Dec 25', 'Forgot the password:\ndana@example.com', 'Tokens:\n- input: 12k\n- output: 3k', 'password:\nsrc/auth2.ts', 'Password:\n********', 'Username\nPassword\nRemember me', '## Token\n\nTOKEN_TTL=15m', '## Secret\n\nsrc/secret2.ts', 'The token:\n```ts\nconst x1 = 2;\n```',
  'הסיסמה ל-staging-2 לא עובדת', 'שמרתי את הסיסמה ל-1Password', 'שלחתי את הסיסמה ל-dana@example.com', 'הסיסמה צריכה להיות 12 תווים', 'הסיסמה תהיה מוצפנת', 'לפני שנה הסיסמה ל-staging-2 הוחלפה', 'שיניתי את המסך, והסיסמה ל-staging-2 לא עובדת', 'הטוקן צריך להיות ב-localStorage',
]));

test('ordinary text stays: commands, links and ids', () => stays([
  'grep -rn "password" src/ | head -20', 'cat secret.txt | sha256sum', 'echo $TOKEN | docker login --password-stdin', 'echo "$TOKEN" | gh secret set API_TOKEN', 'gh secret set API_TOKEN < token.txt', 'gh secret list', 'vercel env add API_TOKEN production',
  'npm config set registry https://registry.example.com', 'git config --global credential.helper manager', 'git log --oneline --grep=token\n4f9c1a7 fix the token\nab12cd3 more', 'git commit -m "Fix the password reset (2nd try)"', 'net user bob',
  'net user bob /active:no', 'net use', 'net use Z: \\\\srv\\share /user:bob', 'net use Z: "\\\\srv\\Shared Folders"', 'redis-cli -p 6379 ping', 'ssh -p 2222 bob@srv.example.com', 'docker run -p 8080:80 -u 1000:1000 image', 'msbuild /p:Configuration=Release',
  'signtool verify /pa app.exe', 'curl -u "$USER:$PASS" https://x.example.com', 'curl -su $LOGIN https://x.example.com', 'psql -h localhost -p 5432 app', 'mysql -u root -p shop', 'kubectl get secret my-secret -o yaml', 'openssl rand -hex 32',
  'htpasswd -c .htpasswd bob', 'sqlcmd -S srv -E -Q "select 1"', 'npm run test -- --grep "token v2"', 'az login --use-device-code', 'printf "%s\\n" a b | sort', 'echo hello | wc -c', 'PASSWORD=*** npm start',
  'run vault login first', 'vault login again', 'vault login -method=github', 'vault login $VAULT_TOKEN', `ssh-keygen -t ed25519 -N '""' -f id`, 'ssh-keygen -N "$PASS" -f id2', 'netsh wlan show profile name="Home2" key=clear', 'aws ssm put-parameter --name x --value file://secret2.txt', 'az keyvault secret set --name x --value "$V2"',
  'CREATE USER bob IDENTIFIED BY ?', 'ALTER USER bob IDENTIFIED BY :pw2', 'ALTER USER bob IDENTIFIED BY PASSWORD ?', "CREATE USER bob IDENTIFIED BY 'password'", 'users are identified by email2',
  'https://docs.example.com/reset/password-rules', 'https://example.com/api/webhook/stripe', 'https://example.com/a/b/pull/123', 'https://example.com/invite/how-it-works-2', 'src/app.ts:120:error:TS2304:Cannot find name', 'http://localhost:5432/app',
  '2001:1234:85a3:0:8a2e:370:7334:1', 'Login: http://localhost:3000/login', 'Login: Google / GitHub', 'Login: localhost:3000', 'sign in: works, then open the settings', 'login: 12:30', 'access: read / write',
]));

test('a very long text that repeats one of these forms is read in one go', () => {
  const pieces = ['token=$', 'x_key=', 'pin=', 'password\n', 'password (', '| password ', '|---', '**password** ', 'password: |\n ', '- name: password\n', '"name":"password",', '<password>', 'סיסמה=$', 'curl -', 'login: a, ', 'a.b:1234:c:d:', 'https://a/reset/', 'a-',
    'set the password to ', 'תשנה את הסיסמה ל-', 'the password should be ', 'password:\n', 'password=f(', 'password="a")', 'process.env.PW || ', 'mnemonic=abandon ability ', 'IDENTIFIED BY ', 'vault login ', 'password=x7|K9'];
  const started = performance.now();
  for (const piece of pieces) maskSecrets(piece.repeat(Math.ceil(100_000 / piece.length)));
  const ms = performance.now() - started;
  assert.ok(ms < 10_000, `${pieces.length} x 100,000 signs took ${Math.round(ms)} ms`);
});

function inTime(text: string): void {
  const started = performance.now();
  maskSecrets(text);
  const ms = performance.now() - started;
  assert.ok(ms < 1200, `${text.length} signs took ${Math.round(ms)} ms: ${text.slice(0, 50)}`);
}

test('a text that fits one of these forms only at its beginning is given up in one go', () => {
  const long = (piece: string): string => piece.repeat(Math.ceil(100_000 / piece.length));
  for (const text of [
    // with two ways to read a switch every further one doubles the time: 28 of them take seconds, 35 never end
    `config set ${'--a '.repeat(28)}x password y`, `git config ${'--a '.repeat(28)}x y password z`,
    // with a new beginning at every sign ten times the length takes a hundred times as long
    `htpasswd ${long('-b ')}\f`, `htpasswd -${long('b')} x`, `x\n${long(' ')}a\n-|\n`, long('eyJ_'), long('eyJabcdef-'), `a${long('-')}a`, `login: admin / ${long(')')}a`, `סיסמה${long(':')}\`\`\`\n `,
    `name: password ${'a:'.repeat(60)} `.repeat(1500), `|${' '.repeat(2000)}${'x '.repeat(1000)}|\n|---|\n`,
    // the forms that look at what stands in front of the name or behind the value
    `change ${'a '.repeat(40)}the password to x7 `.repeat(900), `password=x7${long('|K9')}`, `password=f(${long('"\\')}`, `password=${long('f(')}`, `process.env.${long('PASSWORD_')} || x`, `mnemonic=${long('abandon ')}7`, `password:\n${long('x7')}`,
  ]) inTime(text);
});

test('what belongs to a name is looked for near the name, however long its line or the block below it is', () => {
  inTime(`${'1 '.repeat(2_000_000)}${'ask("password: "), '.repeat(3000)}`);
  const deep = ' '.repeat(210); // deeper than the depth of a line is counted: every block goes on to the end of the text
  inTime(`${deep}password: |\n${deep} $a\n`.repeat(3500));
});
