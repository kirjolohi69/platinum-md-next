'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePortalAccent,
  parseKdeGlobals,
  parseGnomeAccent,
  parseCinnamonTheme,
  readSystemTheme
} = require('../../app/system-theme.cjs');

test('appearance survives reopening, follows system brightness and tolerates damaged preferences', async () => {
  const { readAppearance, saveAppearance, applyAppearance } = await import('../../ui/appearance.mjs');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let saved = null;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true,
    value: { getItem: () => saved, setItem: (_key, value) => { saved = value; } } });
  try {
    assert.deepEqual(readAppearance(), { palette: 'orange', mode: 'system' });
    assert.equal(saveAppearance({ palette: 'blue', mode: 'system' }), true);
    const reopened = readAppearance(), root = { dataset: {} };
    applyAppearance(reopened, root, true); assert.equal(root.dataset.colorScheme, 'dark');
    applyAppearance(reopened, root, false); assert.equal(root.dataset.colorScheme, 'light');
    assert.equal(root.dataset.palette, 'blue');
    saveAppearance({ palette: 'forest', mode: 'dark' });
    applyAppearance(readAppearance(), root, false); assert.equal(root.dataset.colorScheme, 'dark');
    saveAppearance({ palette: 'system', mode: 'system' });
    assert.deepEqual(readAppearance(), { palette: 'system', mode: 'system' });
    saved = '{corrupt'; assert.deepEqual(readAppearance(), { palette: 'orange', mode: 'system' });
    saved = JSON.stringify({ palette: 'unknown', mode: 'unknown' });
    assert.deepEqual(readAppearance(), { palette: 'orange', mode: 'system' });
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});

test('system palette applies contrast-safe tokens and cleans them up when switching palettes', async () => {
  const { applyAppearance, systemThemeTokens, contrastRatio } = await import('../../ui/appearance.mjs');
  const samples = ['#3daee9', '#00aa88', '#f5e027', '#ff0000', '#0d2852', '#ffc0cb', '#ffffff', '#000000', '#808080', null];
  for (const hex of samples) {
    for (const dark of [false, true]) {
      const t = systemThemeTokens(hex, dark);
      const label = `${hex || 'fallback'} (${dark ? 'dark' : 'light'})`;
      assert.ok(contrastRatio(t['--text'], t['--surface']) >= 4.5, `text/surface ${label}`);
      assert.ok(contrastRatio(t['--muted'], t['--surface']) >= 4.5, `muted/surface ${label}`);
      assert.ok(contrastRatio(t['--accent'], t['--surface']) >= 4.5, `accent/surface ${label}`);
      assert.ok(contrastRatio(t['--accent'], t['--subtle']) >= 4.5, `accent/subtle ${label}`);
      assert.ok(contrastRatio(t['--accent-ink'], t['--primary']) >= 4.5, `ink/primary ${label}`);
      assert.ok(contrastRatio(t['--accent-ink'], t['--primary-hover']) >= 4.5, `ink/primary-hover ${label}`);
      assert.ok(contrastRatio(t['--lcd-text'], t['--lcd']) >= 4.5, `lcd ${label}`);
    }
  }

  const vars = new Map();
  const root = {
    dataset: {},
    style: {
      setProperty: (k, v) => vars.set(k, v),
      removeProperty: k => vars.delete(k)
    }
  };
  applyAppearance({ palette: 'system', mode: 'dark' }, root, false, '#00aa88');
  assert.equal(root.dataset.palette, 'system');
  assert.equal(root.dataset.colorScheme, 'dark');
  assert.equal(vars.get('--system-swatch'), '#00aa88');
  assert.ok(vars.has('--accent'));
  assert.ok(vars.has('--bg'));

  applyAppearance({ palette: 'orange', mode: 'light' }, root, false, '#00aa88');
  assert.equal(root.dataset.palette, 'orange');
  assert.equal(vars.get('--system-swatch'), '#00aa88');
  assert.equal(vars.has('--accent'), false);
  assert.equal(vars.has('--bg'), false);
});

test('Linux desktop accent parsers handle portal, KDE, GNOME, Cinnamon and invalid values', async () => {
  assert.equal(parsePortalAccent('(<(0.239215686, 0.682352941, 0.91372549)>,)\n'), '#3daee9');
  assert.equal(parsePortalAccent('(<(-0.1, 0.5, 0.5)>,)'), null);
  assert.equal(parsePortalAccent('(<(1.2, 0.5, 0.5)>,)'), null);
  assert.equal(parsePortalAccent('not-a-color'), null);

  assert.equal(parseKdeGlobals('[Colors:Selection]\nBackgroundNormal=0,170,136\n[General]\nAccentColor=61,174,233\n'), '#3daee9');
  assert.equal(parseKdeGlobals('[Colors:Selection]\nBackgroundNormal=0,170,136\n'), '#00aa88');
  assert.equal(parseKdeGlobals('[General]\nAccentColor=999,0,0\n'), null);

  assert.equal(parseGnomeAccent("'teal'\n"), '#2190a4');
  assert.equal(parseGnomeAccent("'unknown'\n"), null);

  assert.equal(parseCinnamonTheme("'Mint-Y-Dark-Aqua'\n"), '#1f9ede');
  assert.equal(parseCinnamonTheme("'Mint-Y'\n"), '#35a854');
  assert.equal(parseCinnamonTheme("'Adwaita'\n"), null);

  // Priority: portal > KDE > GNOME > Cinnamon > default fallback.
  const fromPortal = await readSystemTheme({
    run: async cmd => cmd === 'gdbus' ? { stdout: '(<(0.0, 0.6667, 0.5333)>,)' } : Promise.reject(new Error('nope')),
    readFile: async () => '[General]\nAccentColor=1,2,3\n'
  });
  assert.deepEqual(fromPortal, { accent: '#00aa88', source: 'portal' });

  const fromKde = await readSystemTheme({
    run: async () => { throw new Error('no dbus'); },
    readFile: async () => '[General]\nAccentColor=61,174,233\n'
  });
  assert.deepEqual(fromKde, { accent: '#3daee9', source: 'kde' });

  const fromCinnamon = await readSystemTheme({
    run: async (cmd, args) => cmd === 'gsettings' && args[1].includes('cinnamon') ? { stdout: "'Mint-Y-Dark-Orange'\n" } : Promise.reject(new Error('no')),
    readFile: async () => { throw new Error('ENOENT'); }
  });
  assert.deepEqual(fromCinnamon, { accent: '#ff7139', source: 'cinnamon' });

  const fallback = await readSystemTheme({
    run: async () => { throw new Error('missing'); },
    readFile: async () => { throw new Error('ENOENT'); }
  });
  assert.deepEqual(fallback, { accent: null, source: 'default' });
});
