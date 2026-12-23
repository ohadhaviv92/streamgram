const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function source(file) {
  return fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8')
    .replace(/import\s+[\s\S]*?from\s+"[^\"]+";\n/g, '')
    .replace(/export /g, '');
}
function locale(search = '', saved = null) {
  const context = vm.createContext({
    URLSearchParams, location: { search },
    localStorage: { getItem: () => saved },
    document: { documentElement: {}, querySelector: () => ({}) },
  });
  vm.runInContext(source('translations.js') + source('i18n.js') + '\napplyLanguage();', context);
  return { context, language: vm.runInContext('language', context) };
}
test('search example appears after selection and follows each language and server inheritance', () => {
  const select = { value: 'he' };
  const example = { hidden: true, innerHTML: '' };
  const context = vm.createContext({
    t: text => text, esc: text => text,
    $: selector => selector.endsWith('-example') ? example : select,
  });
  vm.runInContext(source('search-language.js'), context);
  vm.runInContext('bindSearchLanguageExample("personal-language", "ru")', context);
  assert.equal(example.hidden, true);
  for (const [language, expected] of [
    ['he', 'ליל המתים החיים'], ['ru', 'Ночь живых мертвецов'],
    ['ar', 'ليلة الموتى الأحياء'], ['es', 'La noche de los muertos vivientes'], ['en', 'Night of the Living Dead'],
    ['', 'Ночь живых мертвецов'],
  ]) {
    select.value = language;
    select.onchange();
    assert.equal(example.hidden, false);
    assert.ok(example.innerHTML.includes(expected));
    assert.match(example.innerHTML, /Night of the Living Dead/);
    assert.doesNotMatch(example.innerHTML, /public domain|ליל המתים החיים.*Ночь/);
    if (language === 'en') assert.doesNotMatch(example.innerHTML, / \/ /);
  }
});
test('all supported URL languages override the saved preference and set text direction', () => {
  for (const language of ['en', 'he', 'ru', 'ar', 'es']) {
    const result = locale(`?token=private&lng=${language}`, 'he');
    assert.equal(result.language, language);
    assert.equal(result.context.document.documentElement.dir,
      ['he', 'ar'].includes(language) ? 'rtl' : 'ltr');
  }
});
test('invalid languages fall back to a valid saved preference or English', () => {
  assert.equal(locale('?lng=unknown', 'ru').language, 'ru');
  assert.equal(locale('?lng=constructor', 'unknown').language, 'en');
  assert.equal(locale().language, 'en');
});
test('Russian, Arabic and Spanish cover every Hebrew dashboard translation', () => {
  const { context } = locale();
  for (const lang of ['ru', 'ar', 'es']) {
    const missing = Array.from(vm.runInContext(`Object.keys(he).filter(key => !${lang}[key])`, context));
    assert.deepEqual(missing, []);
  }
});

function authHarness(respond, authOptions = { token: "private" }) {
  const elements = new Map();
  const timers = new Map();
  const calls = [];
  const errors = [];
  let sequence = 0;
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      hidden: false, textContent: '', className: '', innerHTML: '', value: '',
      setAttribute() {}, focus() {}, replaceChildren(...children) { this.children = children; },
    });
    return elements.get(selector);
  };
  const closeListeners = [];
  const dialog = { open: true, addEventListener: (_, fn) => closeListeners.push(fn),
    close() { this.open = false; closeListeners.forEach(fn => fn()); } };
  const context = vm.createContext({
    t: text => text, language: 'he', $: element, dialog: () => dialog, button: () => '',
    document: { createElement: () => ({}) },
    setTimeout: (fn, ms) => { const id = ++sequence; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    api: async (url, options) => { calls.push({ url, options }); return respond(url, options); },
    errorMessage: error => errors.push(error),
    run: async (_, work) => { try { await work(); } catch (error) { errors.push(error); } },
    restoreOffers: [], authOptions,
    offerSettingsRestore: async (token, options) => { vm.runInContext("restoreOffers", context).push({ token, options }); return false; },
    connected: [],
  });
  vm.runInContext(source('auth.js') + '\nconnect(authOptions, token => connected.push(token));', context);
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const fire = async (ms) => {
    const entry = [...timers.entries()].find(([, timer]) => timer.ms === ms);
    assert.ok(entry, `Missing ${ms}ms timer`);
    timers.delete(entry[0]);
    await entry[1].fn();
    await settle();
  };
  return { element, calls, errors, timers, dialog, context, settle, fire };
}
const qr = { qrToken: 'attempt', qrCodeImage: 'data:image/png;base64,test', expiresIn: 60 };
test('QR generates automatically, expiry is red, and regeneration creates a new attempt', async () => {
  const h = authHarness(() => qr);
  await h.settle();
  assert.equal(h.calls[0].url, '/auth/qr/generate');
  assert.equal(h.calls[0].options.token, 'private');
  assert.equal(h.calls[0].options.body, undefined);
  assert.equal(h.element('#generate').hidden, true);
  assert.equal(h.element('#qr-output').children.length, 1);
  await h.fire(60000);
  assert.equal(h.element('#generate').hidden, false);
  assert.equal(h.element('#generate').textContent, 'Regenerate QR code');
  assert.equal(h.element('#qr-status').className, 'qr-expired');
  assert.equal(h.element('#qr-output').children.length, 0);
  assert.equal(h.timers.size, 0);
  await h.element('#generate').onclick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.element('#generate').hidden, true);
  assert.equal(h.element('#qr-status').className, '');
});
test('server expiry exposes regeneration', async () => {
  const h = authHarness(url => {
    if (url.endsWith('generate')) return qr;
    throw new Error('Authentication expired. Start again.');
  });
  await h.settle();
  await h.fire(2000);
  assert.equal(h.element('#generate').hidden, false);
  assert.equal(h.element('#qr-status').className, 'qr-expired');
});
test('scanned QR switches to password without expiring the QR during password entry', async () => {
  const h = authHarness(url => url.endsWith('generate') ? qr : { passwordRequired: true });
  await h.settle();
  await h.fire(2000);
  assert.equal(h.element('#qr-password').hidden, false);
  assert.equal(h.element('#generate').hidden, true);
  assert.equal(h.timers.size, 0);
});
test('generation failure offers retry and method changes ignore late QR responses', async () => {
  const failed = authHarness(() => { throw new Error('Network failed'); });
  await failed.settle();
  assert.equal(failed.element('#generate').textContent, 'Retry');
  assert.equal(failed.element('#generate').hidden, false);
  let resolve;
  const h = authHarness(() => new Promise(done => { resolve = done; }));
  h.element('#phone-mode').onclick();
  resolve(qr);
  await h.settle();
  assert.equal(h.element('#qr-output').children.length, 0);
  assert.equal(h.timers.size, 0);
});
test('closing QR dialog clears polling and expiry timers', async () => {
  const h = authHarness(() => qr);
  await h.settle();
  h.dialog.close();
  assert.equal(h.timers.size, 0);
});

test('QR login offers settings restoration for admin onboarding, invitations, and reconnect before delivering the private link', async () => {
  for (const options of [{}, { invite: 'invitation-secret' }, { token: 'private' }]) {
    const h = authHarness(url => url.endsWith('generate') ? qr : { user: { token: 'connected-token' } }, options);
    await h.settle();
    await h.fire(2000);
    const offers = vm.runInContext('restoreOffers', h.context);
    assert.equal(offers.length, 1);
    assert.equal(offers[0].token, 'connected-token');
    assert.equal(offers[0].options.afterLogin, true);
    assert.deepEqual(Array.from(vm.runInContext('connected', h.context)), ['connected-token']);
    assert.equal(h.dialog.open, false);
  }
});

test('phone login preserves delivery of the private link even if the backup prompt fails', async () => {
  const h = authHarness(url => {
    if (url.endsWith('generate')) return qr;
    if (url.endsWith('send-code')) return { attemptId: 'phone-attempt', message: 'Code sent' };
    return { user: { token: 'phone-token' } };
  });
  await h.settle();
  h.element('#phone-mode').onclick();
  h.element('#phone').value = '+11111';
  await h.element('#send-code').onsubmit({ preventDefault() {} });
  await h.settle();
  vm.runInContext('offerSettingsRestore = async () => { throw new Error("Prompt failed"); };', h.context);
  h.element('#code').value = '12345';
  await h.element('#verify-code').onsubmit({ preventDefault() {} });
  await h.settle();
  assert.deepEqual(Array.from(vm.runInContext('connected', h.context)), ['phone-token']);
});
test('language selector preserves the account URL and updates an existing language parameter', () => {
  const elements = { '#app': {}, '#ui-language': {} };
  const saved = {};
  const location = {
    href: 'https://example.test/?action=settings&token=private&lng=he#settings',
    assign(url) { this.assigned = url; },
  };
  const context = vm.createContext({
    t: text => text, language: 'he', URL,
    supportedLanguages: { en: 'English', he: 'עברית', ru: 'Русский', ar: 'العربية' },
    document: { querySelector: selector => elements[selector] }, location,
    localStorage: { setItem: (key, value) => { saved[key] = value; } },
  });
  vm.runInContext(source('shared.js') + '\nshell();', context);
  elements['#ui-language'].onchange({ target: { value: 'ar' } });
  assert.equal(location.assigned, 'https://example.test/?action=settings&token=private&lng=ar#settings');
  assert.equal(saved['streamgram-ui-language'], 'ar');
  assert.equal((elements['#app'].innerHTML.match(/<option /g) || []).length, 4);
});
test('personal interface language changes only the browser preference without saving account settings', () => {
  const elements = { '#app': {}, '#ui-language': {} };
  const saved = {}, calls = [];
  const location = { href: 'https://example.test/?token=private', assign(url) { this.assigned = url; } };
  const context = vm.createContext({
    t: text => text, language: 'en', URL, supportedLanguages: { en: 'English', he: 'עברית' },
    document: { querySelector: selector => elements[selector] }, location,
    localStorage: { setItem: (key, value) => { saved[key] = value; } },
    fetch: (...args) => { calls.push(args); throw new Error('Interface changes must not update the account'); },
  });
  vm.runInContext(source('shared.js') + '\nshell("personal");', context);
  elements['#ui-language'].onchange({ target: { value: 'he' } });
  assert.equal(location.assigned, 'https://example.test/?token=private&lng=he');
  assert.equal(saved['streamgram-ui-language'], 'he');
  assert.deepEqual(calls, []);
});
test('phone authentication does not send the interface language as an account preference', async () => {
  const h = authHarness(() => qr);
  await h.settle();
  h.element('#phone-mode').onclick();
  h.element('#phone').value = '+15551234';
  h.element('#send-code').onsubmit({ preventDefault() {} });
  await h.settle();
  assert.equal(h.calls.at(-1).url, '/auth/send-code');
  assert.equal(h.calls.at(-1).options.body.language, undefined);
});
test('phone authentication allows and trims 6-digit verification codes', async () => {
  const h = authHarness(url => {
    if (url === '/auth/send-code') return { attemptId: 'att-6', message: 'Code sent via SMS' };
    if (url === '/auth/verify-code') return { success: true, user: { token: 'tok-6' } };
    return qr;
  });
  await h.settle();
  h.element('#phone-mode').onclick();
  assert.match(h.element('#auth-content').innerHTML, /id="code"[^>]*pattern="\[0-9\]\{5,8\}"[^>]*maxlength="8"/);
  h.element('#phone').value = '+15551234';
  h.element('#send-code').onsubmit({ preventDefault() {} });
  await h.settle();
  h.element('#code').value = ' 123456 ';
  h.element('#verify-code').onsubmit({ preventDefault() {} });
  await h.settle();
  assert.equal(h.calls.at(-1).url, '/auth/verify-code');
  assert.equal(h.calls.at(-1).options.body.code, '123456');
  assert.deepEqual(h.context.connected, ['tok-6']);
});
test('first-run search dropdown matches each dashboard language after initialization', async () => {
  for (const language of ['en', 'he', 'ru', 'ar', 'es']) {
    const elements = new Map();
    let selected;
    const context = vm.createContext({
      language, t: text => text,
      $: selector => {
        if (!elements.has(selector)) elements.set(selector, {});
        return elements.get(selector);
      },
      api: async url => url === '/setup/admin-status' ? { preferredLanguage: 'en' } : {},
      bindSearchLanguageExample() {}, shell() {}, pageHead: () => '', protectionFields: () => '', bindProtection() {},
      credentialFields: config => { selected = config.preferredLanguage; return ''; },
      button: () => '', run: async (_, work) => work(),
    });
    vm.runInContext(source('setup.js') + '\nglobalThis.ready = setup();', context);
    await context.ready;
    elements.get('#security').onsubmit({ preventDefault() {} });
    for (let i = 0; i < 12; i++) await Promise.resolve();
    assert.equal(selected, language);
  }
});

test('completed setup opens the admin dashboard without relying on hash routing', async () => {
  const elements = new Map();
  let onConnected;
  let dashboardOpened = 0;
  let dashboardUrl;
  const context = vm.createContext({
    language: 'en', t: text => text,
    $: selector => {
      if (!elements.has(selector)) elements.set(selector, { insertAdjacentHTML() {} });
      return elements.get(selector);
    },
    api: async url => url === '/settings' ? { manifestUrl: 'https://example.test/private/manifest.json' } : {},
    shell() {}, pageHead: () => '', protectionFields: () => '', bindProtection() {},
    credentialFields: () => '', credentialValues: () => ({}), bindSearchLanguageExample() {},
    button: (label, id) => `<button id="${id}">${label}</button>`,
    run: async (_, work) => work(), checksCard: () => '', bindChecks() {},
    connect: (_, callback) => { onConnected = callback; },
    installCard: () => '<section>Install in Stremio</section>',
    history: { replaceState: (_, __, url) => { dashboardUrl = url; } },
    admin: async () => { dashboardOpened++; },
  });
  vm.runInContext(source('setup.js'), context);
  await vm.runInContext('setup()', context);
  elements.get('#security').onsubmit({ preventDefault() {} });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  elements.get('#instance').onsubmit({ preventDefault() {} });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  elements.get('#connect').onclick();
  await onConnected('private-token');
  const completion = elements.get('#main').innerHTML;
  assert.match(completion, /Install in Stremio/);
  assert.match(completion, /Go to dashboard/);
  assert.doesNotMatch(completion, /Add family member|Open personal page/);
  await elements.get('#go-dashboard').onclick();
  assert.equal(dashboardUrl, '/#overview');
  assert.equal(dashboardOpened, 1);
});

function navigationHarness() {
  let context;
  function element() {
    const attributes = new Map();
    const classes = new Set();
    const listeners = new Map();
    return {
      inert: false, hidden: false, style: { top: '' }, attributes, listeners,
      classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) },
      setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key),
      addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key),
      focus() { context.document.activeElement = this; },
    };
  }
  const elements = Object.fromEntries(['#management-sidebar', '#menu-toggle', '#menu-close', '#drawer-backdrop', '.mobile-bar', '#admin-content', '.skip', '#toast', '#app', '#ui-language', '#signout'].map(key => [key, element()]));
  const first = element(), last = element(), activeLink = element();
  const sidebar = elements['#management-sidebar'];
  sidebar.querySelectorAll = () => [first, elements['#menu-close'], activeLink, last];
  sidebar.contains = target => sidebar.querySelectorAll().includes(target);
  const mediaListeners = new Set();
  const mobile = { matches: true, addEventListener: (_, fn) => mediaListeners.add(fn), removeEventListener: (_, fn) => mediaListeners.delete(fn) };
  const keyboard = new Set();
  const scrolls = [];
  context = vm.createContext({
    t: text => text, language: 'en', supportedLanguages: { en: 'English' },
    document: {
      body: element(), activeElement: null,
      querySelector: selector => elements[selector],
      addEventListener: (_, fn) => keyboard.add(fn), removeEventListener: (_, fn) => keyboard.delete(fn),
    },
    window: { matchMedia: () => mobile, scrollY: 240, scrollTo: (...args) => scrolls.push(args) },
  });
  sidebar.querySelector = () => activeLink;
  vm.runInContext(source('shared.js') + '\ndisposeNavigation = bindMobileNavigation();', context);
  const key = (value, shiftKey = false) => {
    let prevented = false;
    keyboard.forEach(fn => fn({ key: value, shiftKey, preventDefault() { prevented = true; } }));
    return prevented;
  };
  const resize = matches => { mobile.matches = matches; mediaListeners.forEach(fn => fn()); };
  return { context, elements, first, last, activeLink, mobile, mediaListeners, keyboard, scrolls, key, resize };
}
test('mobile drawer opens as a modal, locks scrolling, and restores existing background state', () => {
  const h = navigationHarness();
  h.elements['#toast'].inert = true;
  h.context.document.body.style.top = '3px';
  h.elements['#menu-toggle'].onclick();
  assert.equal(h.elements['#management-sidebar'].attributes.get('role'), 'dialog');
  assert.equal(h.elements['#management-sidebar'].attributes.get('aria-modal'), 'true');
  assert.equal(h.elements['#menu-toggle'].attributes.get('aria-expanded'), 'true');
  assert.equal(h.elements['#drawer-backdrop'].hidden, false);
  assert.equal(h.elements['#admin-content'].inert, true);
  assert.equal(h.context.document.body.style.top, '-240px');
  assert.equal(h.context.document.body.classList.contains('navigation-open'), true);
  assert.equal(h.context.document.activeElement, h.elements['#menu-close']);
  h.elements['#menu-close'].onclick();
  assert.equal(h.elements['#management-sidebar'].attributes.has('aria-modal'), false);
  assert.equal(h.elements['#menu-toggle'].attributes.get('aria-expanded'), 'false');
  assert.equal(h.elements['#drawer-backdrop'].hidden, true);
  assert.equal(h.elements['#admin-content'].inert, false);
  assert.equal(h.elements['#toast'].inert, true);
  assert.equal(h.context.document.body.style.top, '3px');
  assert.equal(h.context.document.body.classList.contains('navigation-open'), false);
  assert.deepEqual(h.scrolls, [[0, 240]]);
  assert.equal(h.context.document.activeElement, h.elements['#menu-toggle']);
});
test('drawer traps keyboard focus and supports Escape, backdrop, and current-page navigation', () => {
  const h = navigationHarness();
  for (const dismiss of [() => h.key('Escape'), () => h.elements['#drawer-backdrop'].onclick(), () => h.elements['#management-sidebar'].listeners.get('click')({ target: { closest: () => h.activeLink } })]) {
    h.elements['#menu-toggle'].onclick();
    h.last.focus();
    assert.equal(h.key('Tab'), true);
    assert.equal(h.context.document.activeElement, h.first);
    assert.equal(h.key('Tab', true), true);
    assert.equal(h.context.document.activeElement, h.last);
    dismiss();
    assert.equal(h.elements['#drawer-backdrop'].hidden, true);
    assert.equal(h.context.document.activeElement, h.elements['#menu-toggle']);
  }
});
test('breakpoint changes close the drawer and move focus to visible controls', () => {
  const h = navigationHarness();
  h.elements['#menu-toggle'].onclick();
  h.resize(false);
  assert.equal(h.context.document.body.classList.contains('navigation-open'), false);
  assert.equal(h.context.document.activeElement, h.activeLink);
  h.elements['#menu-toggle'].onclick();
  assert.equal(h.elements['#drawer-backdrop'].hidden, true);
  h.context.document.activeElement = h.context.document.body;
  h.resize(true);
  assert.equal(h.context.document.activeElement, h.elements['#menu-toggle']);
});
test('shell rerenders remove drawer listeners and release modal state', () => {
  const h = navigationHarness();
  h.elements['#menu-toggle'].onclick();
  vm.runInContext('shell("admin", "Overview");', h.context);
  assert.equal(h.keyboard.size, 1);
  assert.equal(h.mediaListeners.size, 1);
  assert.equal(h.context.document.body.classList.contains('navigation-open'), false);
  h.elements['#menu-toggle'].onclick();
  vm.runInContext('shell();', h.context);
  assert.equal(h.keyboard.size, 0);
  assert.equal(h.mediaListeners.size, 0);
  assert.equal(h.elements['#management-sidebar'].listeners.size, 0);
  assert.equal(h.context.document.body.classList.contains('navigation-open'), false);
  assert.equal(h.elements['#admin-content'].inert, false);
});

test('invitation list displays escaped names and deletes used records', async () => {
  const main = { innerHTML: '' }, create = {};
  const remove = { dataset: { deleteInvite: 'used-id' } };
  const calls = [];
  let list = [{ id: 'used-id', name: '<Alice>', status: 'used', createdAt: 1, expiresAt: 2 }];
  const context = vm.createContext({
    t: value => value, language: 'en',
    esc: value => String(value).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    $: selector => selector === '#main' ? main : create,
    pageHead: () => '', button: () => '', badge: () => '', icon: () => '',
    document: { querySelectorAll: selector => selector === '[data-delete-invite]' && list.length ? [remove] : [] },
    api: async (url, options) => {
      calls.push({ url, options });
      if (options?.method === 'DELETE') { list = []; return { success: true }; }
      return list;
    },
    run: async (_, work) => work(),
  });
  vm.runInContext(source('admin.js'), context);
  await vm.runInContext('invitations()', context);
  assert.match(main.innerHTML, /&lt;Alice&gt;/);
  assert.match(main.innerHTML, /data-delete-invite="used-id"/);
  assert.doesNotMatch(main.innerHTML, /data-revoke=/);
  await remove.onclick();
  assert.equal(calls[1].url, '/admin/invitations/used-id/record');
  assert.equal(calls[1].options.method, 'DELETE');
  assert.match(main.innerHTML, /No invitations yet/);
});

test('invitation greeting escapes the recipient name and supports unnamed invitations', async () => {
  for (const name of ['<Alice>', '']) {
    const main = { innerHTML: '' }, connectButton = {};
    const context = vm.createContext({
      shell() {}, t: text => text,
      esc: value => value.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      api: async () => ({ name }), button: () => '',
      $: selector => selector === '#main' ? main : connectButton,
    });
    vm.runInContext(source('setup.js'), context);
    await vm.runInContext('invitation("secret")', context);
    assert.match(main.innerHTML, name ? /Hi &lt;Alice&gt;, you’re invited to StreamGram/ : /You’re invited/);
    assert.doesNotMatch(main.innerHTML, /<Alice>/);
  }
});

test('personal page hides account names and saves language without changing the name', async () => {
  const elements = new Map(), calls = [];
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { innerHTML: '', value: 'he' });
    return elements.get(selector);
  };
  const context = vm.createContext({
    bindSearchLanguageExample() {}, shell() {}, t: text => text, $: element, esc: value => String(value ?? ""),
    badge: () => '', installCard: () => '', button: () => '', languageOptions: () => '',
    api: async (url, options) => { calls.push({ url, options }); return { name: 'Admin label' }; },
    run: async (_, work) => work(), toast() {},
  });
  vm.runInContext('const settingsBackupCard = () => \"\"; const bindSettingsBackup = () => {};\n' + source('personal.js'), context);
  await vm.runInContext('personal("private")', context);
  assert.doesNotMatch(element('#main').innerHTML, /Admin label|id="name"|Display name/);
  await element('#preferences').onsubmit({ preventDefault() {} });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/settings');
  assert.equal(calls[1].options.body.language, 'he');
});

test('signed-in admins edit the account name in the original preferences form', async () => {
  const elements = new Map(), calls = [];
  let saving;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { innerHTML: '', value: selector === '#name' ? 'New label' : 'he' });
    return elements.get(selector);
  };
  const context = vm.createContext({
    bindSearchLanguageExample() {}, shell() {}, t: text => text, $: element, esc: value => String(value ?? ''),
    badge: () => '', installCard: () => '', button: () => '', languageOptions: () => '',
    api: async (url, options) => { calls.push({ url, options }); return { canEditName: true, name: 'Admin label' }; },
    run: (_, work) => { saving = work(); return saving; }, toast() {},
  });
  vm.runInContext('const settingsBackupCard = () => \"\"; const bindSettingsBackup = () => {};\n' + source('personal.js'), context);
  await vm.runInContext('personal("private")', context);
  assert.match(element('#main').innerHTML, /<h1>Admin label<\/h1>/);
  assert.match(element('#main').innerHTML, /id="name".*value="Admin label"/);
  element('#preferences').onsubmit({ preventDefault() {} });
  await saving;
  assert.equal(calls[1].url, '/name');
  assert.equal(calls[1].options.body.name, 'New label');
  assert.equal(calls[2].url, '/settings');
  assert.equal(element('h1').textContent, 'New label');
});

test('catalogs load only saved channels, search on demand and serialize automatic saves', async () => {
  const nodes = new Map(), calls = [];
  const makeEl = () => ({
    value: '', children: [],
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); },
    addEventListener() {},
  });
  const element = selector => {
    if (!nodes.has(selector)) nodes.set(selector, makeEl());
    return nodes.get(selector);
  };
  let failNext = false, resolveLate;
  const context = vm.createContext({
    bindSearchLanguageExample() {}, shell() {}, t: text => text, $: element, esc: String,
    badge: () => '', installCard: () => '', button: () => '', languageOptions: () => '',
    document: { createElement: makeEl }, dialog: makeEl,
    api: async (url, options) => {
      calls.push({ url, options });
      if (options.method) {
        if (failNext) { failNext = false; throw new Error('Save failed'); }
        return { success: true };
      }
      if (url === '/settings') return {};
      if (url === '/folders') return { folders: [{id: 1, title: 'A'}, {id: 2, title: 'B'}] };
      if (url === '/series-channels/selected') return {
        channels: [{id: '-1001', title: 'News', scanStatus: 'ready', seasonCount: 2, episodeCount: 161}],
        pinnedIds: ['-1001'], liveIds: ['-1001'], seriesIds: ['-1001'], customSeries: [],
      };
      if (url.endsWith('q=late')) return new Promise(resolve => { resolveLate = resolve; });
      if (url.includes('offset=2')) return { channels: [{id: '-1004', title: 'Drama 2'}] };
      return { channels: [{id: '-1002', title: 'פסק דין 🇹🇷 IL'}, {id: '34', title: 'Saved Messages'}], hasMore: true, nextOffset: 2 };
    },
    setTimeout: fn => fn(), clearTimeout() {}, run: async (_, work) => work(), toast() {},
  });
  vm.runInContext('const settingsBackupCard = () => ""; const bindSettingsBackup = () => {};\n' + source('personal.js'), context);
  await vm.runInContext('personal("private")', context);
  assert.equal(calls.length, 1);
  assert.match(element('#main').innerHTML, /filter-all.*aria-pressed="true".*All.*📌.*Pinned to catalog.*📺.*Live TV.*🎬.*Entire channel as series.*🗂️.*Custom series.*📁.*Folders/);
  const catalogs = element('#catalogs');
  catalogs.open = element('#main').innerHTML.includes('<details id="catalogs" open>');
  assert.equal(catalogs.open, true);
  assert.match(element('#main').innerHTML, /Catalogs, Live TV, and Custom Series/);
  assert.match(element('#main').innerHTML, /Choose Telegram channels and folders.*custom series by keyword/);
  await catalogs.ontoggle();
  assert.deepEqual(calls.map(c => c.url), ['/settings', '/series-channels/selected', '/folders']);
  const list = element('#channels-list');
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].children.length, 3);
  element('#filter-folders').onclick();
  assert.equal(element('#channel-panel').hidden, true);
  assert.equal(element('#folder-panel').hidden, false);
  element('#filter-custom').onclick();
  assert.equal(element('#channel-panel').hidden, false);
  assert.equal(element('#folder-panel').hidden, true);
  assert.equal(list.children.length, 0);
  assert.equal(element('#filter-all').ariaPressed, 'false');
  element('#filter-channels').onclick();
  assert.equal(list.children.length, 1);
  element('#filter-all').onclick();
  assert.equal(element('#filter-all').ariaPressed, 'true');
  assert.equal(element('#folder-panel').hidden, false);
  assert.equal(calls.length, 3);
  list.children[0].onclick();
  const roles = element('#channel-roles');
  assert.equal(roles.children[3].textContent, '2 seasons · 161 episodes');
  await roles.children[4].onclick();
  assert.equal(calls.at(-1).url, '/series-channels/-1001/rescan');
  const change = (row, value) => {
    row.children[0].checked = value;
    return row.children[0].onchange();
  };
  const folders = element('#folders-list').children;
  await Promise.all(folders.map(row => change(row, true)));
  assert.deepEqual(Array.from(calls.at(-1).options.body.folderIds), [1, 2]);
  const search = element('#channel-search');
  search.value = 'פסק דין il';
  search.oninput();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1).url, '/channels?limit=50&offset=0&q=' + encodeURIComponent(search.value));
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /פסק דין 🇹🇷 IL/);
  await element('#more-channels').onclick();
  assert.equal(list.children.length, 2);
  list.children[0].onclick();
  await change(roles.children[1], true);
  element('#filter-live-channels').onclick();
  assert.equal(list.children.length, 1);
  element('#filter-all').onclick();
  assert.equal(list.children.length, 2);
  assert.equal(calls.at(-1).url, '/live-channels');
  assert.deepEqual(Array.from(calls.at(-1).options.body.channelIds), ['-1001', '-1002']);
  failNext = true;
  await change(roles.children[0], true);
  assert.equal(roles.children[0].children[0].checked, false);
  assert.equal(element('#role-status').textContent, 'Save failed');
  await change(roles.children[2], true);
  assert.equal(calls.at(-1).url, '/series-channels');
  assert.deepEqual(Array.from(calls.at(-1).options.body.channelIds), ['-1001', '-1002']);
  search.value = 'late';
  search.oninput();
  search.value = ' ';
  search.oninput();
  resolveLate({ channels: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(list.children.length, 2);
  assert.equal(calls.at(-1).url, '/channels?limit=50&offset=0&q=late');
  assert.ok(calls.every(call => call.options.token === 'private'));
});

test('personal dashboard supports custom series preview, create, edit, rescan, and delete', async () => {
  const elements = new Map();
  const calls = [];
  const makeEl = () => ({
    value: '', checked: false, disabled: false, hidden: false, innerHTML: '', textContent: '',
    children: [], listeners: [],
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); },
    addEventListener(name, fn) { this.listeners.push({ name, fn }); },
    close() { this.closed = true; this.listeners.filter(l => l.name === 'close').forEach(l => l.fn()); },
  });
  const element = (selector, root) => {
    const key = root ? `${root._id}:${selector}` : selector;
    if (!elements.has(key)) elements.set(key, makeEl());
    return elements.get(key);
  };
  let dialogSeq = 0;
  let lastDialog = null;
  const context = vm.createContext({
    URL, location: { origin: 'https://stream.example', replace() {} }, history: { replaceState() {} },
    connect() {},
    confirmAction: async () => true,
    errorMessage(err) { throw err; },
    dialog: (title, html) => {
      const d = makeEl();
      d._id = `dialog-${++dialogSeq}`;
      d.title = title;
      d.html = html;
      lastDialog = d;
      return d;
    },
    bindSearchLanguageExample() {}, shell() {}, t: text => text, $: element, esc: value => String(value ?? ''),
    badge: () => '', installCard: () => '', button: () => '', languageOptions: () => '',
    document: { createElement: () => makeEl() },
    api: async (url, options) => {
      calls.push({ url, options });
      if (url === '/settings') return { manifestUrl: 'https://stream.example/private/manifest.json', telegramConnected: true };
      if (url === '/series-channels/selected') {
        return {
          channels: [{ id: '-100555', title: 'הכבוד של אשרף לצפייה ישירה', isSelected: false }],
          hasMore: false, nextOffset: 1, selectedIds: [],
          customSeries: [
            {
              id: 'existing1234', channelId: '-100555', channelTitle: 'הכבוד של אשרף לצפייה ישירה',
              title: 'הכבוד של אשרף', keywords: ['הכבוד של אשרף', 'Eşref'],
              scanStatus: 'ready', seasonCount: 2, episodeCount: 63,
            },
          ],
        };
      }
      if (url === '/series-channels/custom/preview') {
        return {
          success: true, channelId: '-100555', channelTitle: 'הכבוד של אשרף לצפייה ישירה',
          matchedVideos: 20, seasonCount: 5, episodeCount: 20, truncated: false,
          samples: [{ season: 2, episode: 1, code: 'S02E01', fileName: 'גומורה ע2 פ1.mp4', caption: 'עונה 2 פרק 1', title: 'עונה 2 פרק 1' }],
        };
      }
      if (url === '/series-channels/custom' && options.method === 'POST') {
        return {
          success: true,
          series: {
            id: 'new567890abc', channelId: options.body.channelId, channelTitle: 'הכבוד של אשרף לצפייה ישירה',
            title: options.body.title, keywords: options.body.keywords, scanStatus: 'scanning',
          },
        };
      }
      if (url === '/series-channels/custom/existing1234/rescan') {
        return { success: true, id: 'existing1234', seasonCount: 2, episodeCount: 64, videoCount: 64, lastScannedAt: 1000, truncated: false };
      }
      if (url === '/series-channels/custom/existing1234' && options.method === 'PUT') {
        return {
          success: true,
          series: {
            id: 'existing1234', channelId: options.body.channelId, channelTitle: 'הכבוד של אשרף לצפייה ישירה',
            title: options.body.title, keywords: options.body.keywords, scanStatus: 'ready', seasonCount: 2, episodeCount: 64,
          },
        };
      }
      if (url === '/series-channels/custom/existing1234' && options.method === 'DELETE') {
        return { success: true, id: 'existing1234' };
      }
      return { folders: [], channels: [], hasMore: false, nextOffset: 0, selectedIds: [] };
    },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    run: async (_, work) => work(), toast() {},
  });
  vm.runInContext('const settingsBackupCard = () => \"\"; const bindSettingsBackup = () => {};\n' + source('personal.js'), context);
  await vm.runInContext('personal("private")', context);
  element('#catalogs').open = true;
  await element('#catalogs').ontoggle();
  element('#channels-list', element('#catalogs')).children[0].onclick();
  const menu = lastDialog;

  // Existing saved custom series renders with counts and Edit / Rescan / Delete buttons
  const customList = element('#customSeries-list', menu);
  assert.equal(customList.children.length, 1);
  assert.equal(customList.children[0].children[0].children[0].textContent, 'הכבוד של אשרף');
  assert.match(customList.children[0].children[0].children[1].textContent, /2 seasons · 63 episodes/);

  // Click "+ Custom series" from channel row -> opens Add dialog pre-selected to that channel
  const channelExtractBtn = element('#add-custom-series', menu);
  channelExtractBtn.onclick();
  assert.equal(lastDialog.title, 'Add custom series');
  assert.doesNotMatch(lastDialog.html, /type="search"/);
  element('#cs-title', lastDialog).value = 'גומורה';
  element('#cs-keywords', lastDialog).value = 'גומורה, Gomorrah';

  // Live Test / Preview renders counts & sample episodes without saving
  await element('#cs-preview', lastDialog).onclick();
  const previewCall = calls.find(c => c.url === '/series-channels/custom/preview');
  assert.deepEqual(Array.from(previewCall.options.body.keywords), ['גומורה', 'Gomorrah']);
  assert.match(element('#cs-preview-result', lastDialog).innerHTML, /5 seasons · 20 episodes/);
  assert.match(element('#cs-preview-result', lastDialog).innerHTML, /S02E01/);

  // Save creates the new custom series and adds it to the list
  await element('#cs-form', lastDialog).onsubmit({ preventDefault() {} });
  assert.equal(lastDialog.closed, true);
  assert.equal(customList.children.length, 2);

  // Rescan, Edit, and Delete on existing custom series
  assert.equal(customList.children[0].children[2].hidden, true);
  customList.children[0].children[1].onclick();
  assert.equal(customList.children[0].children[2].hidden, false);
  const [editBtn, rescanBtn] = customList.children[0].children[2].children;
  await rescanBtn.onclick();
  assert.match(customList.children[0].children[0].children[1].textContent, /2 seasons · 64 episodes/);

  editBtn.onclick();
  assert.equal(lastDialog.title, 'Edit custom series');
  assert.doesNotMatch(lastDialog.html, /type="search"/);
  element('#cs-title', lastDialog).value = 'הכבוד של אשרף HD';
  element('#cs-keywords', lastDialog).value = 'הכבוד של אשרף, Eşref';
  await element('#cs-form', lastDialog).onsubmit({ preventDefault() {} });
  assert.ok(calls.some(c => c.url === '/series-channels/custom/existing1234' && c.options.method === 'PUT'));
  assert.equal(customList.children[0].children[0].children[0].textContent, 'הכבוד של אשרף HD');

  customList.children[0].children[1].onclick();
  await customList.children[0].children[2].children[2].onclick();
  assert.ok(calls.some(c => c.url === '/series-channels/custom/existing1234' && c.options.method === 'DELETE'));
  assert.equal(customList.children.length, 1);
});

function notificationsHarness(respond, connected = true) {
  const nodes = new Map();
  for (const selector of ['form', 'button.primary', '#notifications-enabled', '#notification-bot-token', '#notification-chat-id', '#notification-test', '#notification-delivery', '#recovery-enabled']) {
    nodes.set(selector, { value: '', checked: false, placeholder: '', textContent: '' });
  }
  nodes.get('form').querySelector = selector => nodes.get(selector);
  const selected = [{ value: 'account_joined' }, { value: 'admin_lockout' }];
  const section = { isConnected: connected, innerHTML: '', querySelector: selector => nodes.get(selector), querySelectorAll: () => selected };
  const calls = [], pending = [], toasts = [];
  const context = vm.createContext({
    Date, t: text => text, esc: text => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
    api: async (url, options) => { calls.push({ url, options }); return respond(url, options); },
    run: (_button, callback) => { const promise = callback(); pending.push(promise); return promise; },
    toast: message => toasts.push(message),
  });
  vm.runInContext(source('notifications.js'), context);
  return { context, section, nodes, calls, pending, toasts };
}
const notificationSettings = { enabled: false, botTokenConfigured: true, chatId: '12345', events: ['account_joined'], lastDelivery: null };
test('notifications form offers five translated choices and preserves a blank saved secret', async () => {
  const h = notificationsHarness((_url, options) => options?.method === 'PUT'
    ? { ...notificationSettings, ...options.body, botTokenConfigured: true } : notificationSettings);
  await h.context.bindNotifications(h.section);
  for (const event of ['account_joined', 'account_deleted', 'admin_login', 'admin_password_failed', 'admin_lockout']) {
    assert.ok(h.section.innerHTML.includes(`value="${event}"`));
  }
  assert.ok(h.section.innerHTML.includes('type="password"'));
  assert.ok(h.section.innerHTML.includes('placeholder="****"'));
  h.nodes.get('#notifications-enabled').checked = true;
  h.nodes.get('#notification-chat-id').value = '-10012345';
  h.nodes.get('#notification-bot-token').value = '';
  h.nodes.get('form').onsubmit({ preventDefault() {} });
  await h.pending[0];
  assert.equal(h.calls[1].options.method, 'PUT');
  assert.equal(h.calls[1].options.body.botToken, '');
  assert.equal(h.calls[1].options.body.enabled, true);
  assert.deepEqual(Array.from(h.calls[1].options.body.events), ['account_joined', 'admin_lockout']);
  assert.equal(h.nodes.get('#notification-bot-token').value, '');
  assert.ok(h.toasts.includes('Settings saved'));
});
test('notification tests use saved settings and refresh delivery feedback', async () => {
  let tested = false;
  const h = notificationsHarness((url) => {
    if (url.endsWith('/test')) { tested = true; return { success: true }; }
    return { ...notificationSettings, lastDelivery: tested ? { at: '2026-10-12T10:00:00Z', success: true } : null };
  });
  await h.context.bindNotifications(h.section);
  h.nodes.get('#notification-bot-token').value = 'unsaved-secret';
  await h.nodes.get('#notification-test').onclick();
  assert.equal(h.calls[1].url, '/admin/notifications/test');
  assert.equal(h.calls[1].options.body, undefined);
  assert.equal(h.calls[2].url, '/admin/notifications');
  assert.ok(h.nodes.get('#notification-delivery').textContent.includes('Telegram message sent'));
});
test('notification delivery failures refresh feedback and load failures remain visible', async () => {
  let tested = false;
  const h = notificationsHarness(url => {
    if (url.endsWith('/test')) { tested = true; throw new Error('Test failed'); }
    return { ...notificationSettings, lastDelivery: tested ? { at: '2026-10-12T10:00:00Z', success: false } : null };
  });
  await h.context.bindNotifications(h.section);
  await assert.rejects(h.nodes.get('#notification-test').onclick(), /Test failed/);
  assert.ok(h.nodes.get('#notification-delivery').textContent.includes('Telegram delivery failed'));
  const failed = notificationsHarness(() => { throw new Error('Unavailable'); });
  await failed.context.bindNotifications(failed.section);
  assert.ok(failed.section.innerHTML.includes('role="alert"'));
  const navigated = notificationsHarness(() => notificationSettings, false);
  await navigated.context.bindNotifications(navigated.section);
  assert.equal(navigated.section.innerHTML, '');
});
test('notification settings copy has translations in every supported dashboard language', () => {
  const { context } = locale();
  for (const lang of ['he', 'ru', 'ar', 'es']) {
    const missing = Array.from(vm.runInContext(`['Telegram notifications', 'Enable Telegram notifications', 'Bot token', 'Destination chat ID', 'Notification types', 'Account joined', 'Account deleted', 'Successful admin login', 'Failed admin password', 'Admin password lockout', 'Send test notification', 'Telegram message sent'].filter(key => !${lang}[key])`, context));
    assert.deepEqual(missing, []);
  }
});

test('reset fragment is captured and removed before any normal bootstrap or personal routing', async () => {
  const calls = [];
  const context = vm.createContext({
    URLSearchParams, location: { hash: '#reset-password=secret', pathname: '/', search: '?token=personal' },
    history: { replaceState: (...args) => calls.push(['history', ...args]) },
    applyLanguage() {}, passwordReset: token => calls.push(['reset', token]),
    api: () => { throw new Error('Must not fetch bootstrap'); },
    personal: () => { throw new Error('Must not open personal page'); },
  });
  vm.runInContext(source('app.js'), context);
  await Promise.resolve();
  assert.deepEqual(calls, [['history', null, '', '/?token=personal'], ['reset', 'secret']]);
});
function resetHarness(respond) {
  const nodes = new Map();
  for (const selector of ['#main', '#reset-form', '#reset-password', '#reset-confirm', '#reset-error', '#reset-form button', '#reset-request'])
    nodes.set(selector, { value: '', innerHTML: '', textContent: '' });
  const calls = [], pending = [], toasts = [];
  let openedAdmin = 0;
  const context = vm.createContext({
    t: text => text, $: selector => nodes.get(selector), shell() {},
    api: async (url, options) => { calls.push({ url, options }); return respond(url, options); },
    run: (_button, callback) => { const promise = callback(); pending.push(promise); return promise; },
    toast: text => toasts.push(text), admin: async () => openedAdmin++,
  });
  vm.runInContext(source('password-reset.js'), context);
  context.passwordReset('secret');
  return { nodes, calls, pending, toasts, openedAdmin: () => openedAdmin };
}
test('reset page checks confirmation and saves the token/password before opening admin', async () => {
  const h = resetHarness(() => ({ success: true }));
  assert.equal(h.calls.length, 0); // Opening does not consume the link.
  h.nodes.get('#reset-password').value = 'new-password';
  h.nodes.get('#reset-confirm').value = 'different';
  h.nodes.get('#reset-form').onsubmit({ preventDefault() {} });
  assert.equal(h.nodes.get('#reset-error').textContent, 'Passwords do not match');
  assert.equal(h.calls.length, 0);
  h.nodes.get('#reset-confirm').value = 'new-password';
  h.nodes.get('#reset-form').onsubmit({ preventDefault() {} });
  await h.pending[0];
  assert.equal(h.calls[0].url, '/admin/password-reset/complete');
  assert.equal(h.calls[0].options.body.token, 'secret');
  assert.equal(h.calls[0].options.body.password, 'new-password');
  assert.equal(h.openedAdmin(), 1);
  assert.ok(h.toasts.includes('Password changed'));
});
test('expired reset offers a new request without exposing destination or storing the token', async () => {
  const h = resetHarness(url => {
    if (url.endsWith('/complete')) throw Object.assign(new Error('Expired'), { status: 400 });
    return { success: true };
  });
  h.nodes.get('#reset-password').value = h.nodes.get('#reset-confirm').value = 'new-password';
  h.nodes.get('#reset-form').onsubmit({ preventDefault() {} });
  await h.pending[0];
  assert.match(h.nodes.get('#reset-error').textContent, /invalid or expired/);
  assert.equal(h.openedAdmin(), 0);
  h.nodes.get('#reset-request').onclick();
  await h.pending[1];
  assert.equal(h.calls[1].url, '/admin/password-reset/request');
  assert.match(h.toasts[0], /If recovery is configured/);
});
test('recovery is grouped with notification options and uses the standard notification test', async () => {
  const h = notificationsHarness((_url, options) => options?.method === 'PUT'
    ? { ...notificationSettings, ...options.body } : notificationSettings);
  await h.context.bindNotifications(h.section);
  h.nodes.get('#recovery-enabled').checked = true;
  h.nodes.get('#notification-chat-id').value = '-10098765';
  assert.doesNotMatch(h.section.innerHTML, /id="recovery-chat-id"/);
  h.nodes.get('form').onsubmit({ preventDefault() {} });
  await h.pending[0];
  assert.equal(h.calls[1].options.body.passwordRecoveryEnabled, true);
  assert.equal(h.calls[1].options.body.chatId, '-10098765');
  assert.equal(h.calls[1].options.body.recoveryChatId, undefined);
  assert.equal(h.calls[1].options.body.enabled, false);
  assert.match(h.section.innerHTML, /<fieldset><legend>Notification types<\/legend>(?:(?!<\/fieldset>)[\s\S])*id="recovery-enabled"/);
  assert.doesNotMatch(h.section.innerHTML, /recovery-test|Send recovery test/);
  h.nodes.get('#notification-test').onclick();
  await h.pending[1];
  assert.equal(h.calls[2].url, '/admin/notifications/test');
  assert.equal(h.calls[2].options.body, undefined);
});

function settingsPageHarness(file, render) {
  const nodes = new Map(), calls = [], pending = [], bound = [];
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      value: '', checked: false, required: false, isConnected: true, files: [], innerHTML: '',
      closest: () => ({ insertAdjacentHTML: (_position, html) => { nodes.get('#main').innerHTML += html; } }),
      querySelector: child => node(`${selector} ${child}`),
    });
    return nodes.get(selector);
  };
  const data = { publicUrl: 'https://stream.example', preferredLanguage: 'en', adminPasswordConfigured: true, adminProtection: true };
  const context = vm.createContext({
    $: node, t: text => text, esc: text => String(text), languageOptions: () => '',
    button: (_label, id) => `<button id="${id}"></button>`,
    location: { origin: 'https://stream.example', assign: url => bound.push(['navigate', url]) },
    checksCard: () => '<section data-configuration-checks></section>',
    bindChecks: () => ({ invalidate() {}, check: async () => {} }), bindSearchLanguageExample() {},
    bindNotifications: async () => bound.push(['notifications']), bindProtection() {}, protectionFields: () => '',
    api: async (url, options) => { calls.push({ url, options }); return data; },
    run: (_button, action) => { const promise = action(); pending.push(promise); return promise; },
    toast() {}, confirmAction: async () => true,
    TELEGRAM_API_TUTORIAL_ID: 'telegram', TMDB_ACCESS_TOKEN_TUTORIAL_ID: 'tmdb', tutorialHref: id => `#tutorials/${id}`,
  });
  vm.runInContext(source(file), context);
  context[render](data);
  return { nodes, node, calls, pending, bound, context };
}
test('server settings save credentials independently and do not initialize admin notifications', async () => {
  const h = settingsPageHarness('settings.js', 'renderSettings');
  const html = h.node('#main').innerHTML;
  assert.match(html, /Server settings/);
  assert.doesNotMatch(html, /protection-form|restore-form|notifications-card|Admin password/);
  assert.deepEqual(h.bound, []);
  for (const [id, value] of [['public-url', 'https://new.example/'], ['api-id', '12345'], ['api-hash', 'api-secret'], ['tmdb-token', 'tmdb-secret'], ['default-language', 'he']])
    h.node(`#${id}`).value = value;
  h.node('#credentials').onsubmit({ preventDefault() {} });
  await h.pending[0];
  assert.equal(h.calls[0].url, '/setup/config');
  const payload = h.calls[0].options.body;
  assert.equal(payload.publicUrl, 'https://new.example');
  assert.equal(payload.preferredLanguage, 'he');
  assert.equal(payload.apiHash, 'api-secret');
  assert.equal(payload.adminPassword, undefined);
  assert.equal(payload.adminProtection, undefined);
});
test('admin settings save password protection and restore backups independently of server credentials', async () => {
  const h = settingsPageHarness('admin-settings.js', 'renderAdminSettings');
  assert.match(h.node('#main').innerHTML, /Admin settings/);
  assert.doesNotMatch(h.node('#main').innerHTML, /id="credentials"|data-configuration-checks|id="clear-cache"/);
  assert.deepEqual(h.bound, [['notifications']]);
  h.node('#protection').checked = true;
  h.node('#admin-password').value = 'new-password';
  h.node('#protection-form').onsubmit({ preventDefault() {} });
  await h.pending[0];
  assert.equal(h.calls[0].url, '/setup/config');
  assert.equal(h.calls[0].options.body.adminPassword, 'new-password');
  assert.equal(h.calls[0].options.body.adminProtection, true);
  assert.equal(h.calls[0].options.body.publicUrl, undefined);
  assert.equal(h.node('#admin-password').value, '');
  h.node('#backup-file').files = [{ text: async () => JSON.stringify({ users: {} }) }];
  await h.node('#restore-form').onsubmit({ preventDefault() {} });
  await h.pending[1];
  assert.equal(h.calls[1].url, '/setup/config/import');
  assert.deepEqual(h.bound[1], ['navigate', '/']);
});
test('sidebar highlights separate settings pages and preserves the existing server settings URL', () => {
  const h = navigationHarness();
  vm.runInContext('shell("admin", "Admin settings")', h.context);
  assert.match(h.elements['#app'].innerHTML, /href="#admin-settings" aria-current="page"/);
  assert.match(h.elements['#app'].innerHTML, /href="#settings" >.*Server settings/);
  vm.runInContext('shell("admin", "Server settings")', h.context);
  assert.match(h.elements['#app'].innerHTML, /href="#settings" aria-current="page"/);
  assert.doesNotMatch(h.elements['#app'].innerHTML, /href="#admin-settings" aria-current/);
});
test('admin routes open the matching settings page without loading account lists', async () => {
  for (const [hash, expected] of [['#settings', 'server'], ['#admin-settings', 'admin']]) {
    const rendered = [], calls = [];
    const main = { innerHTML: '', focus() {} };
    const context = vm.createContext({
      location: { hash }, window: {}, $: () => main, t: text => text,
      api: async url => { calls.push(url); return url === '/admin/session' ? { authenticated: true } : {}; },
      shell: (_mode, tab) => rendered.push(['tab', tab]),
      renderSettings: () => rendered.push(['page', 'server']),
      renderAdminSettings: () => rendered.push(['page', 'admin']),
    });
    vm.runInContext(source('admin.js'), context);
    await context.admin();
    assert.equal(rendered[1][1], expected);
    assert.equal(calls.includes('/admin/accounts'), false);
  }
});

test('HTTP skips the Stremio HTTPS check without a connection warning, while API failures still warn', async () => {
  const results = { innerHTML: '', textContent: '' }, retry = {}, warning = {};
  const root = { isConnected: true, querySelector: selector => selector === '#check-configuration' ? retry : results };
  const data = {
    checkedAt: '2026-10-24T12:00:00Z',
    telegram: { status: 'passed', message: 'Telegram accepted the API ID and hash.' },
    tmdb: { status: 'passed', message: 'TMDB API is working.' },
    streamingHttps: { status: 'skipped', message: 'Nuvio supports HTTP.' },
  };
  const context = vm.createContext({
    t: text => text, esc: text => String(text), language: 'en',
    location: { hash: '#settings' }, api: async () => data,
  });
  vm.runInContext(source('checks.js'), context);
  const checks = context.bindChecks(root, { warning });
  await checks.check();
  assert.equal(warning.hidden, true);
  assert.match(results.innerHTML, /HTTPS for Stremio/);
  assert.match(results.innerHTML, /badge neutral">Skipped/);
  data.tmdb = { status: 'failed', message: 'TMDB rejected the bearer token.' };
  await checks.check();
  assert.equal(warning.hidden, false);
  assert.match(warning.innerHTML, /TMDB API/);
  assert.doesNotMatch(warning.innerHTML, /HTTPS for Stremio/);
});

const backupPreview = {
  success: true, status: 'available', available: true, messageId: 42,
  language: 'he',
  contentHash: 'a'.repeat(64), createdAt: '2026-12-18T10:00:00.000Z',
  counts: { folders: 1, channels: 2, liveChannels: 3, seriesChannels: 4, customSeries: 5 },
};
function backupHarness(respond, options = { afterLogin: true }) {
  const elements = new Map(), calls = [], toasts = [], listeners = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { disabled: false, textContent: '', innerHTML: '' });
    return elements.get(selector);
  };
  const d = {
    open: true,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    close() { this.open = false; for (const fn of listeners.get('close') || []) fn(); },
  };
  const context = vm.createContext({
    t: text => text, language: 'en', esc: value => String(value), $: element,
    button: () => '', dialog: () => d, toast: value => toasts.push(value),
    api: async (path, options) => { calls.push({ path, options }); return respond(path, options); },
  });
  vm.runInContext(source('settings-backup.js'), context);
  context.restoreOptions = options;
  const result = vm.runInContext('offerSettingsRestore("private", restoreOptions)', context);
  const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
  return { context, element, calls, toasts, dialog: d, result, settle };
}

test('settings backup discovery previews date and counts without applying settings; Skip and dismissal preserve preferences', async () => {
  for (const dismiss of ['skip', 'close']) {
    const h = backupHarness(() => ({ ...backupPreview, language: dismiss === 'skip' ? 'he' : null }));
    await h.settle();
    assert.match(h.element('#restore-preview').innerHTML, /2026/);
    assert.match(h.element('#restore-preview').innerHTML, /Custom series: 5/);
    assert.match(h.element('#restore-preview').innerHTML, dismiss === 'skip' ? /Search language: Hebrew/ : /Search language: Use instance default/);
    assert.equal(h.element('#restore-confirm').disabled, false);
    if (dismiss === 'skip') h.element('#restore-skip').onclick(); else h.dialog.close();
    assert.equal(await h.result, false);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].options.token, 'private');
  }
});

test('settings restoration sends only the previewed ID and hash after confirmation', async () => {
  const h = backupHarness(path => path.endsWith('/restore') ? { success: true } : backupPreview);
  await h.settle();
  await h.element('#restore-confirm').onclick();
  assert.equal(await h.result, true);
  const request = h.calls[1];
  assert.equal(request.path, '/settings/backup/restore');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.token, 'private');
  assert.deepEqual(JSON.parse(JSON.stringify(request.options.body)), { messageId: 42, contentHash: 'a'.repeat(64) });
  assert.deepEqual(h.toasts, ['Settings restored']);
});

test('missing login backups continue immediately; failed checks allow retry or skip without blocking login', async () => {
  const missing = backupHarness(() => ({ available: false, status: 'missing' }));
  assert.equal(await missing.result, false);
  const h = backupHarness(() => { throw new Error('Telegram unavailable'); });
  await h.settle();
  assert.match(h.element('#restore-preview').textContent, /Unable to check/);
  assert.equal(h.element('#restore-confirm').textContent, 'Retry');
  await h.element('#restore-confirm').onclick();
  assert.equal(h.calls.length, 2);
  h.element('#restore-skip').onclick();
  assert.equal(await h.result, false);
});

test('a changed backup requires a fresh preview and another confirmation, and failed restore can be skipped', async () => {
  let reads = 0, restores = 0;
  const h = backupHarness(path => {
    if (!path.endsWith('/restore')) return { ...backupPreview, contentHash: (++reads === 1 ? 'a' : 'b').repeat(64) };
    if (++restores === 1) throw Object.assign(new Error('Changed'), { status: 409 });
    return { success: true };
  });
  await h.settle();
  await h.element('#restore-confirm').onclick();
  assert.match(h.element('#restore-preview').textContent, /changed/);
  assert.equal(h.dialog.open, true);
  await h.element('#restore-confirm').onclick();
  assert.equal(restores, 1);
  assert.equal(reads, 2);
  await h.element('#restore-confirm').onclick();
  assert.equal(await h.result, true);
  assert.equal(h.calls[3].options.body.contentHash, 'b'.repeat(64));

  const failed = backupHarness(path => {
    if (path.endsWith('/restore')) throw new Error('Telegram unavailable');
    return backupPreview;
  });
  await failed.settle();
  await failed.element('#restore-confirm').onclick();
  assert.match(failed.element('#restore-preview').textContent, /Unable to restore/);
  assert.equal(failed.element('#restore-skip').disabled, false);
  failed.element('#restore-skip').onclick();
  assert.equal(await failed.result, false);
});

test('closing the restore prompt during discovery ignores late results', async () => {
  let finish;
  const h = backupHarness(() => new Promise(resolve => { finish = resolve; }));
  h.dialog.close();
  assert.equal(await h.result, false);
  finish(backupPreview);
  await h.settle();
  assert.equal(h.calls.length, 1);
});

test('all backup status messages are explicit and translated in every dashboard language', async () => {
  const { context } = locale();
  for (const status of ['invalid', 'unsupported', 'oversized', 'identity-mismatch']) {
    const h = backupHarness(() => ({ available: false, status }));
    await h.settle();
    assert.ok(h.element('#restore-preview').innerHTML.length > 10);
    assert.equal(h.element('#restore-confirm').textContent, 'Retry');
    h.dialog.close();
    await h.result;
  }
  const keys = Array.from(source('settings-backup.js').matchAll(/"([^"\n]+)"/g), match => match[1])
    .filter(text => /[A-Z]/.test(text[0]) && !text.startsWith('GET') && text !== 'POST');
  for (const lang of ['he', 'ru', 'ar', 'es']) {
    for (const key of keys) {
      assert.ok(vm.runInContext(`${lang}[${JSON.stringify(key)}]`, context), `${lang}: ${key}`);
    }
  }
});

test('login waits for the restore choice before navigating to the private account', async () => {
  const h = authHarness(url => url.endsWith('generate') ? qr : { user: { token: 'connected-token' } });
  await h.settle();
  vm.runInContext('let finishRestore; offerSettingsRestore = () => new Promise(resolve => { finishRestore = resolve; });', h.context);
  const polling = h.fire(2000);
  await h.settle();
  assert.equal(vm.runInContext('connected.length', h.context), 0);
  vm.runInContext('finishRestore(false)', h.context);
  await polling;
  assert.deepEqual(Array.from(vm.runInContext('connected', h.context)), ['connected-token']);
});

test('personal backup controls discover on load, save only on click, and report recoverable save failures', async () => {
  const elements = new Map(), calls = [], toasts = [];
  const card = { isConnected: true };
  const element = selector => {
    if (selector === '#settings-backup') return card;
    if (!elements.has(selector)) elements.set(selector, { disabled: false, innerHTML: '', textContent: '' });
    return elements.get(selector);
  };
  let failSave = false;
  const context = vm.createContext({
    t: text => text, language: 'en', esc: value => String(value), $: element,
    toast: value => toasts.push(value), run: async (_, work) => work(),
    api: async (path, options) => {
      calls.push({ path, options });
      if (options.method === 'POST' && failSave) throw new Error('Telegram unavailable');
      return options.method === 'POST' ? backupPreview : { available: false, status: 'missing' };
    },
  });
  vm.runInContext(source('settings-backup.js') + '\nbindSettingsBackup("private", () => {});', context);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, undefined);
  assert.equal(element('#backup-restore').disabled, true);
  await element('#backup-save').onclick();
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[1].options.token, 'private');
  assert.equal(calls[1].options.body, undefined);
  assert.equal(element('#backup-restore').disabled, false);
  assert.deepEqual(toasts, ['Settings backed up']);
  failSave = true;
  await element('#backup-save').onclick();
  assert.match(element('#backup-status').textContent, /Unable to back up/);
  assert.equal(toasts.length, 1);
});

test('embedded credential forms omit env fields and help, and hidden values are absent from saves', () => {
  const elements = new Map([
    ['#public-url', { value: '' }], ['#default-language', { value: 'he' }],
  ]);
  const context = vm.createContext({
    t: text => text, esc: value => String(value ?? ''), location: { origin: 'http://localhost:3000' },
    $: selector => elements.get(selector), languageOptions: () => '',
    TELEGRAM_API_TUTORIAL_ID: 'telegram', TMDB_ACCESS_TOKEN_TUTORIAL_ID: 'tmdb',
  });
  vm.runInContext(source('settings.js'), context);
  context.config = { apiIdConfigured: true, apiHashConfigured: true, tmdbConfigured: true,
    credentialVisibility: { apiId: false, apiHash: false, tmdbBearerToken: false },
    apiIdPreview: '**345', apiHashPreview: '***hash', tmdbTokenPreview: '***tmdb',
  };
  const html = vm.runInContext('credentialFields(config, { embedded: true })', context);
  assert.doesNotMatch(html, /api-id|api-hash|tmdb-token|telegram-secret-help|tmdb-secret-help|\*\*345/);
  assert.match(html, /public-url/);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(credentialValues())', context)), { publicUrl: '', preferredLanguage: 'he' });
  context.config.credentialVisibility = { apiId: false, apiHash: true, tmdbBearerToken: true };
  const mixed = vm.runInContext('credentialFields(config, { embedded: true })', context);
  assert.doesNotMatch(mixed, /id="api-id"/);
  assert.match(mixed, /id="api-hash"/);
  assert.match(mixed, /id="tmdb-token"/);
});

function embeddedHarness({ initialized = true, authenticated = true, config = {}, addon = { status: 'no-account', manifestUrl: null }, connected = true } = {}) {
  const nodes = new Map();
  const calls = [];
  let connectContext, connectedCallback;
  const element = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: '', checked: false, innerHTML: '', insertAdjacentHTML(_position, html) { this.innerHTML += html; } });
    return nodes.get(selector);
  };
  const context = vm.createContext({
    URL, t: text => text, $: element, shell() {}, button: text => text,
    credentialFields: (data) => { calls.push(['fields', data]); return '<div>credentials</div>'; },
    credentialValues: () => ({ tmdbBearerToken: 'entered-token' }), protectionFields: () => '', bindProtection() {}, bindSearchLanguageExample() {},
    run: async (_button, work) => work(),
    connect: (scope, callback) => { connectContext = scope; connectedCallback = callback; },
    personal: async (token, options) => calls.push(['personal', token, options]),
    api: async (url, options = {}) => {
      calls.push([url, options]);
      if (url === '/setup/status') return { managementInitialized: initialized };
      if (url === '/admin/session') return { authenticated };
      if (url === '/setup/admin-status') return { apiIdConfigured: true, apiHashConfigured: true, tmdbConfigured: true, ...config };
      if (url === '/embedded/addon') return addon;
      if (url === '/telegram-status') return { isConnected: connected };
      return {};
    },
  });
  vm.runInContext(source('embedded.js'), context);
  return { context, calls, nodes, element, connectContext: () => connectContext, connectedCallback: () => connectedCallback, start: () => vm.runInContext('embedded()', context) };
}

test('fresh embedded setup initializes without a password and skips already supplied credentials', async () => {
  const h = embeddedHarness({ initialized: false });
  await h.start();
  const init = h.calls.find(([url]) => url === '/setup/initialize');
  assert.deepEqual(JSON.parse(JSON.stringify(init[1].body)), { adminProtection: false });
  assert.match(h.element('#main').innerHTML, /Connect Telegram/);
  assert.doesNotMatch(h.element('#main').innerHTML, /Install|Invitations/);
  h.element('#embedded-connect').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(h.connectContext())), {});
  assert.equal(typeof h.connectedCallback(), 'function');
});

test('embedded setup shows only missing credential inputs and saves before continuing', async () => {
  const h = embeddedHarness({ config: { tmdbConfigured: false } });
  await h.start();
  const fields = h.calls.find(([kind]) => kind === 'fields')[1];
  assert.deepEqual(JSON.parse(JSON.stringify(fields.credentialVisibility)), { apiId: false, apiHash: false, tmdbBearerToken: true });
  assert.equal(h.calls.some(([url]) => url === '/embedded/addon'), false);
  await h.element('#embedded-credentials').onsubmit({ preventDefault() {} });
  assert.ok(h.calls.some(([url]) => url === '/setup/config'));
});

test('embedded protected instances show login without requesting account or credential data', async () => {
  const h = embeddedHarness({ authenticated: false });
  await h.start();
  assert.match(h.element('#main').innerHTML, /embedded-login/);
  assert.equal(h.calls.some(([url]) => url === '/setup/admin-status' || url === '/embedded/addon'), false);
});

test('returning embedded users open account controls with manifest-only presentation; expired sessions reconnect the same account', async () => {
  const addon = { status: 'ready', manifestUrl: 'http://localhost:3000/prefix/private-account/manifest.json' };
  const h = embeddedHarness({ addon });
  await h.start();
  const personal = h.calls.find(([kind]) => kind === 'personal');
  assert.equal(personal[1], 'private-account');
  assert.equal(personal[2].embedded, true);
  assert.equal(personal[2].manifestUrl, addon.manifestUrl);
  assert.equal(typeof personal[2].onDeleted, 'function');
  const expired = embeddedHarness({ addon, connected: false });
  await expired.start();
  expired.element('#embedded-connect').onclick();
  assert.equal(expired.connectContext().token, 'private-account');
  assert.equal(expired.calls.some(([kind]) => kind === 'personal'), false);
});

test('embedded selection errors never open an arbitrary account or offer creating another', async () => {
  for (const status of ['selection-required', 'account-unavailable']) {
    const h = embeddedHarness({ addon: { status, manifestUrl: null } });
    await h.start();
    assert.match(h.element('#main').innerHTML, /STREAMGRAM_ADDON_ACCOUNT_TOKEN/);
    assert.equal(h.calls.some(([kind]) => kind === 'personal'), false);
    assert.equal(h.nodes.has('#embedded-connect'), false);
  }
});

test('embedded app routing opens the selected account flow instead of invitation or personal admin UI', async () => {
  for (const search of ['?invite=invitation', '?token=private&action=settings', '']) {
    const calls = [];
    const context = vm.createContext({
      URLSearchParams, location: { hash: '', search }, applyLanguage() {},
      api: async url => { calls.push(url); return { embedded: true }; },
      embedded: async () => calls.push('embedded'),
      personal() { throw new Error('Unexpected personal routing'); },
      invitation() { throw new Error('Unexpected invitation routing'); },
    });
    vm.runInContext(source('app.js'), context);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.deepEqual(calls, ['/setup/status', 'embedded']);
  }
});

test('embedded personal settings render only a manifest link and return to setup after deletion', async () => {
  const elements = new Map();
  const calls = [];
  let deleted = false, copied;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { innerHTML: '', value: 'en' });
    return elements.get(selector);
  };
  const context = vm.createContext({
    bindSearchLanguageExample() {}, shell() {}, t: text => text, $: element, esc: value => String(value ?? ''),
    badge: () => '', installCard: () => { throw new Error('Embedded mode must not render install buttons'); },
    button: (label, id) => `<button id="${id}">${label}</button>`, languageOptions: () => '',
    settingsBackupCard: () => '', bindSettingsBackup() {},
    api: async (url, options) => { calls.push({ url, options }); return { canEditName: true, name: 'Owner', manifestUrl: 'http://localhost:3000/private/manifest.json' }; },
    run: async (_button, work) => work(), confirmAction: async () => true,
    copy: value => { copied = value; }, onDeleted: () => { deleted = true; },
  });
  vm.runInContext(source('personal.js'), context);
  await vm.runInContext('personal("private", { embedded: true, onDeleted })', context);
  assert.match(element('#main').innerHTML, /Manifest URL/);
  assert.doesNotMatch(element('#main').innerHTML, /id="name"|Install in Stremio|Install in Nuvio/);
  element('#copy-manifest').onclick();
  assert.equal(copied, 'http://localhost:3000/private/manifest.json');
  await element('#delete-account').onclick();
  assert.equal(deleted, true);
  assert.equal(calls.at(-1).url, '/auth/logout/private');
  assert.equal(calls.at(-1).options.token, 'private');
});
