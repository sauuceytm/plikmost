// Test end-to-end: dwa niezależne konteksty przeglądarki (jak dwa urządzenia).
// Uruchom:  python3 -m http.server 8000   oraz   LANG=C.UTF-8 node tests/e2e.js
// (LANG=C.UTF-8 jest potrzebne na Linuksie bez locale UTF-8 – inaczej Chromium
//  zamienia polskie nazwy pobieranych plików na „download”)
// Opcjonalnie: URL=http://127.0.0.1:8000/ MB=64 node tests/e2e.js
const { chromium } = require('playwright');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL = process.env.URL || 'http://127.0.0.1:8000/';
const MB = Number(process.env.MB || 64);
const results = [];
const check = (name, ok, extra = '') => {
  results.push([name, ok]);
  console.log((ok ? 'OK   ' : 'FAIL ') + name + (extra ? ' – ' + extra : ''));
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

(async () => {
  const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  const ctxA = await browser.newContext({ acceptDownloads: true });
  const ctxB = await browser.newContext({ acceptDownloads: true });
  const A = await ctxA.newPage();
  const B = await ctxB.newPage();
  const errors = [];
  for (const [n, p] of [['A', A], ['B', B]]) {
    p.on('pageerror', (e) => errors.push(n + ': ' + e.message));
    p.on('console', (m) => { if (m.type() === 'error') errors.push(n + ' console: ' + m.text()); });
  }
  await A.goto(URL);
  await B.goto(URL);

  // --- parowanie ---
  await A.click('#btn-host');
  await A.waitForFunction(() => document.getElementById('offer-text').value.startsWith('PM1|O|'));
  const offer = await A.inputValue('#offer-text');
  console.log('oferta (' + offer.length + ' B):', offer);

  // QR -> jsQR musi zwrócić identyczny tekst
  const decoded = await A.evaluate(() => {
    const c = document.getElementById('qr-offer');
    const img = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    const r = window.jsQR(img.data, img.width, img.height);
    return r && r.data;
  });
  check('QR oferty dekoduje się do tego samego tekstu', decoded === offer);

  // B: wklejenie oferty
  await B.click('#btn-join');
  await B.$eval('#screen-join details', (d) => { d.open = true; });
  await B.fill('#offer-input', offer);
  await B.click('#btn-paste-offer');
  await B.waitForFunction(() => document.getElementById('answer-text').value.startsWith('PM1|A|'));
  const answer = await B.inputValue('#answer-text');
  console.log('odpowiedź (' + answer.length + ' B):', answer);

  // A: zła odpowiedź (z innej sesji) ma zostać odrzucona
  const fake = answer.split('|');
  fake[8] = 'ZZZZ';
  await A.$eval('#screen-host details:last-of-type', (d) => { d.open = true; });
  await A.fill('#answer-input', fake.join('|'));
  await A.click('#btn-paste-answer');
  const msg = await A.textContent('#msg');
  check('odpowiedź z innej sesji odrzucona', /innej/.test(msg), msg);

  await A.fill('#answer-input', answer);
  await A.click('#btn-paste-answer');

  // --- weryfikacja SAS ---
  await A.waitForFunction(() => /^\d{3} \d{3}$/.test(document.getElementById('sas').textContent), null, { timeout: 20000 });
  await B.waitForFunction(() => /^\d{3} \d{3}$/.test(document.getElementById('sas').textContent), null, { timeout: 20000 });
  const sasA = await A.textContent('#sas');
  const sasB = await B.textContent('#sas');
  check('kody weryfikacyjne identyczne', sasA === sasB, sasA + ' / ' + sasB);

  // plik nie może przejść przed potwierdzeniem – sekcja transferu ukryta
  check('transfer zablokowany przed potwierdzeniem', await A.isHidden('#screen-transfer'));
  await A.click('#btn-sas-ok');
  check('jedno potwierdzenie nie wystarcza', await A.isHidden('#screen-transfer'));
  await B.click('#btn-sas-ok');
  await A.waitForSelector('#screen-transfer', { state: 'visible' });
  await B.waitForSelector('#screen-transfer', { state: 'visible' });
  check('po obu potwierdzeniach ekran transferu', true);

  // --- duży plik A -> B ---
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plikmost-'));
  const big = crypto.randomBytes(MB * 1024 * 1024 + 12345);
  const bigPath = path.join(tmp, 'duzy plik.bin');
  fs.writeFileSync(bigPath, big);
  await A.setInputFiles('#file-input', bigPath);
  await B.waitForSelector('#list-in .item');
  const t0 = Date.now();
  const dlP = B.waitForEvent('download', { timeout: 180000 });
  await B.click('#list-in .item .btn.primary');
  const dl = await dlP;
  const secs = (Date.now() - t0) / 1000;
  const out = path.join(tmp, 'odebrany');
  await dl.saveAs(out);
  const got = fs.readFileSync(out);
  check('duży plik: suma SHA-256 zgodna', sha(got) === sha(big), (big.length / 1048576).toFixed(1) + ' MB w ' + secs.toFixed(1) + ' s');
  check('duży plik: nazwa pobierania', dl.suggestedFilename() === 'duzy plik.bin', dl.suggestedFilename());
  await A.waitForFunction(() => /zweryfikowano/.test(document.querySelector('#list-out .item .item-status').textContent));
  check('nadawca widzi potwierdzenie weryfikacji', true);

  // --- kilka plików B -> A, w tym pusty, jeden odrzucony ---
  const f1 = crypto.randomBytes(300000);
  const f2 = Buffer.alloc(0);
  const f3 = crypto.randomBytes(5000);
  await B.setInputFiles('#file-input', [
    { name: 'zdjecie.jpg', mimeType: 'image/jpeg', buffer: f1 },
    { name: 'pusty.txt', mimeType: 'text/plain', buffer: f2 },
    { name: 'odrzuc.dat', mimeType: 'application/octet-stream', buffer: f3 },
  ]);
  await A.waitForFunction(() => document.querySelectorAll('#list-in .item').length === 3);
  const itemsA = A.locator('#list-in .item');
  await itemsA.nth(2).locator('.btn.danger').click(); // odrzuć trzeci
  const downloads = [];
  A.on('download', (d) => downloads.push(d));
  await itemsA.nth(0).locator('.btn.primary').click();
  await itemsA.nth(1).locator('.btn.primary').click();
  await A.waitForFunction(() => Array.from(document.querySelectorAll('#list-in .item-status')).filter((e) => /zweryfikowano/.test(e.textContent)).length === 2, null, { timeout: 30000 });
  await new Promise((r) => setTimeout(r, 500));
  const byName = {};
  for (const d of downloads) byName[d.suggestedFilename()] = fs.readFileSync(await d.path());
  check('plik 1 B->A poprawny', byName['zdjecie.jpg'] && sha(byName['zdjecie.jpg']) === sha(f1));
  check('pusty plik B->A poprawny', byName['pusty.txt'] && byName['pusty.txt'].length === 0);
  await B.waitForFunction(() => /odrzucił/.test(document.querySelectorAll('#list-out .item-status')[2].textContent));
  check('odrzucenie widoczne u nadawcy', true);

  // --- anulowanie w trakcie przez odbiorcę, potem kolejny plik działa ---
  const big2 = crypto.randomBytes(256 * 1024 * 1024);
  fs.writeFileSync(path.join(tmp, 'anuluj.bin'), big2);
  await A.setInputFiles('#file-input', path.join(tmp, 'anuluj.bin'));
  await B.waitForFunction(() => document.querySelectorAll('#list-in .item').length === 2);
  const it2 = B.locator('#list-in .item').nth(1);
  await it2.locator('.btn.primary').click();
  await B.waitForFunction(() => document.querySelectorAll('#list-in progress')[1].value > 0.05, null, { timeout: 60000 });
  await it2.locator('.btn.danger').click();
  await A.waitForFunction(() => /anulował/.test(document.querySelectorAll('#list-out .item-status')[1].textContent), null, { timeout: 20000 });
  check('anulowanie przez odbiorcę widoczne u nadawcy', true);

  const small = crypto.randomBytes(777777);
  await A.setInputFiles('#file-input', { name: 'po-anulowaniu.bin', buffer: small, mimeType: 'application/octet-stream' });
  await B.waitForFunction(() => document.querySelectorAll('#list-in .item').length === 3);
  const dl3P = B.waitForEvent('download', { timeout: 60000 });
  await B.locator('#list-in .item').nth(2).locator('.btn.primary').click();
  const dl3 = await dl3P;
  check('transfer po anulowaniu poprawny', sha(fs.readFileSync(await dl3.path())) === sha(small));

  // --- sanityzacja „dziwnej” nazwy pliku ---
  const weirdName = '..‮evil<>:"|?*\u0007​ Zażółć gęślą jaźń' + 'x'.repeat(200) + '.bin';
  await A.setInputFiles('#file-input', { name: weirdName, mimeType: 'text/plain', buffer: Buffer.from('test') });
  await B.waitForFunction(() => document.querySelectorAll('#list-in .item').length === 4);
  const shownName = await B.locator('#list-in .item').last().locator('.item-name').textContent();
  console.log('nazwa u odbiorcy:', JSON.stringify(shownName));
  check('nazwa oczyszczona', !/[‮​<>:"|?*\u0007]/.test(shownName) && !shownName.startsWith('.')
    && shownName.includes('Zażółć gęślą jaźń') && shownName.endsWith('.bin') && Array.from(shownName).length <= 120 && Buffer.byteLength(shownName) <= 200);
  const dl4P = B.waitForEvent('download');
  await B.locator('#list-in .item').last().locator('.btn.primary').click();
  const dl4Name = (await dl4P).suggestedFilename();
  check('pobranie ma oczyszczoną nazwę', dl4Name === shownName, JSON.stringify(dl4Name));

  // --- rozłączenie ---
  A.on('dialog', (d) => d.accept());
  await A.click('#btn-disconnect');
  await B.waitForSelector('#screen-start', { state: 'visible', timeout: 10000 });
  const bMsg = await B.textContent('#msg');
  check('druga strona wie o rozłączeniu', /zakończyło/.test(bMsg), bMsg);

  // --- stara oferta nie działa w nowej sesji ---
  await B.click('#btn-join');
  await B.$eval('#screen-join details', (d) => { d.open = true; });
  await B.fill('#offer-input', offer);
  await B.click('#btn-paste-offer');
  await B.waitForSelector('#screen-answer', { state: 'visible' });
  const oldAnswer = await B.inputValue('#answer-text');
  await A.click('#btn-host');
  await A.waitForFunction(() => document.getElementById('offer-text').value.startsWith('PM1|O|'));
  await A.$eval('#screen-host details:last-of-type', (d) => { d.open = true; });
  await A.fill('#answer-input', oldAnswer);
  await A.click('#btn-paste-answer');
  check('stara oferta/odpowiedź nie paruje nowej sesji', /innej/.test(await A.textContent('#msg')));

  // --- CSP: brak zewnętrznych żądań ---
  check('brak błędów JS / CSP w konsoli', errors.length === 0, errors.join(' | '));

  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter((r) => !r[1]).length;
  console.log('\n' + (results.length - failed) + '/' + results.length + ' testów OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
