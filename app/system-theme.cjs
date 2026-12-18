'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runTool } = require('./runner.cjs');

// Official GNOME 47+ accent palette values.
const GNOME_ACCENTS = Object.freeze({
  blue: '#3584e4',
  teal: '#2190a4',
  green: '#3a944a',
  yellow: '#c88800',
  orange: '#ed5b00',
  red: '#e62d42',
  pink: '#d56199',
  purple: '#9141ac',
  slate: '#6f8396'
});

// Linux Mint (Cinnamon) Mint-Y theme accent variants.
const MINT_ACCENTS = Object.freeze({
  aqua: '#1f9ede',
  blue: '#0c75de',
  brown: '#aa876a',
  grey: '#70737a',
  orange: '#ff7139',
  pink: '#e54980',
  purple: '#8c5dd9',
  red: '#e82127',
  sand: '#c5a07c',
  teal: '#199ca8',
  green: '#35a854'
});

function rgbToHex(r, g, b) {
  const parts = [r, g, b].map(v => Math.round(v));
  if (parts.some(v => !Number.isFinite(v) || v < 0 || v > 255)) return null;
  return '#' + parts.map(v => v.toString(16).padStart(2, '0')).join('');
}

// Parses `gdbus call ... Settings.ReadOne org.freedesktop.appearance accent-color`
// e.g. "(<(0.23921568627450981, 0.68235294117647061, 0.9137254901960784)>,)"
function parsePortalAccent(output) {
  if (typeof output !== 'string') return null;
  const match = output.match(/\(\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*\)/);
  if (!match) return null;
  const rgb = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (rgb.some(v => !Number.isFinite(v) || v < 0 || v > 1)) return null;
  return rgbToHex(rgb[0] * 255, rgb[1] * 255, rgb[2] * 255);
}

// Parses KDE Plasma's kdeglobals for [General] AccentColor or [Colors:Selection] BackgroundNormal.
function parseKdeGlobals(text) {
  if (typeof text !== 'string') return null;
  let section = '';
  let accent = null;
  let selection = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    const match = val.match(/^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*\d{1,3})?$/);
    if (!match) continue;
    const hex = rgbToHex(Number(match[1]), Number(match[2]), Number(match[3]));
    if (!hex) continue;
    if (section === 'General' && key === 'AccentColor') accent = hex;
    else if (section === 'Colors:Selection' && key === 'BackgroundNormal') selection = hex;
  }
  return accent || selection;
}

function parseGnomeAccent(output) {
  if (typeof output !== 'string') return null;
  const name = output.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  return GNOME_ACCENTS[name] || null;
}

function parseCinnamonTheme(output) {
  if (typeof output !== 'string') return null;
  const theme = output.trim().replace(/^['"]|['"]$/g, '');
  const match = theme.match(/^Mint-[YL](?:-Dark)?(?:-(Aqua|Blue|Brown|Grey|Orange|Pink|Purple|Red|Sand|Teal))?$/i);
  if (!match) return null;
  return MINT_ACCENTS[(match[1] || 'green').toLowerCase()] || null;
}

async function readSystemTheme({
  run = runTool,
  readFile = p => fs.readFile(p, 'utf8'),
  env = process.env,
  home = os.homedir()
} = {}) {
  try {
    const res = await run('gdbus', [
      'call', '--session',
      '--dest', 'org.freedesktop.portal.Desktop',
      '--object-path', '/org/freedesktop/portal/desktop',
      '--method', 'org.freedesktop.portal.Settings.ReadOne',
      'org.freedesktop.appearance', 'accent-color'
    ], { timeoutMs: 1200, maxBytes: 4096 });
    const accent = parsePortalAccent(res.stdout);
    if (accent) return { accent, source: 'portal' };
  } catch { /* Portal unavailable or accent-color unset. */ }

  try {
    const configRoot = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const text = await readFile(path.join(configRoot, 'kdeglobals'));
    const accent = parseKdeGlobals(text);
    if (accent) return { accent, source: 'kde' };
  } catch { /* Not KDE or kdeglobals absent. */ }

  try {
    const res = await run('gsettings', ['get', 'org.gnome.desktop.interface', 'accent-color'],
      { timeoutMs: 1000, maxBytes: 1024 });
    const accent = parseGnomeAccent(res.stdout);
    if (accent) return { accent, source: 'gnome' };
  } catch { /* Not GNOME 47+ or gsettings absent. */ }

  try {
    const res = await run('gsettings', ['get', 'org.cinnamon.desktop.interface', 'gtk-theme'],
      { timeoutMs: 1000, maxBytes: 1024 });
    const accent = parseCinnamonTheme(res.stdout);
    if (accent) return { accent, source: 'cinnamon' };
  } catch { /* Not Cinnamon or gsettings absent. */ }

  return { accent: null, source: 'default' };
}

module.exports = {
  rgbToHex,
  parsePortalAccent,
  parseKdeGlobals,
  parseGnomeAccent,
  parseCinnamonTheme,
  readSystemTheme
};
