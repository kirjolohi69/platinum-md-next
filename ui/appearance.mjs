export const palettes = [
  { id: 'system', name: 'System', description: 'Follow your desktop colour' },
  { id: 'orange', name: 'Walkman orange', description: 'Copper, silver and an LCD glow' },
  { id: 'red', name: 'Red', description: 'Bright red with silver trim' },
  { id: 'yellow', name: 'Yellow', description: 'Golden yellow and charcoal' },
  { id: 'forest', name: 'Forest', description: 'Soft greens and warm neutrals' },
  { id: 'blue', name: 'Midnight blue', description: 'Cool blue and brushed silver' },
  { id: 'silver', name: 'Silver', description: 'Brushed metal and graphite' },
  { id: 'burgundy', name: 'Burgundy', description: 'Deep red and champagne trim' },
  { id: 'violet', name: 'Violet', description: 'Soft lavender and plum' }
];
export const defaultAppearance = Object.freeze({ palette: 'orange', mode: 'system' });
export const fallbackSystemAccent = '#3584e4';
const storageKey = 'platinum-md-next.appearance.v1';

const SYSTEM_TOKEN_NAMES = [
  '--bg', '--surface', '--subtle', '--text', '--muted',
  '--border', '--line', '--border-strong', '--silver',
  '--accent', '--accent-hover', '--accent-ink',
  '--primary', '--primary-hover', '--metal',
  '--tint', '--hover', '--focus', '--lcd', '--lcd-text'
];

export function parseHexColor(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!match) return null;
  const num = parseInt(match[1], 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function rgbToHsl([r, g, b]) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h * 360, s, l];
}

function hslToRgb(h, s, l) {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sc = Math.max(0, Math.min(1, s));
  const lc = Math.max(0, Math.min(1, l));
  if (sc === 0) {
    const v = Math.round(lc * 255);
    return [v, v, v];
  }
  const q = lc < 0.5 ? lc * (1 + sc) : lc + sc - lc * sc;
  const p = 2 * lc - q;
  const channel = t => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [channel(hn + 1 / 3) * 255, channel(hn) * 255, channel(hn - 1 / 3) * 255];
}

const hslHex = (h, s, l) => rgbToHex(hslToRgb(h, s, l));

function luminance(rgb) {
  const linear = rgb.map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function contrastRatio(hexA, hexB) {
  const a = parseHexColor(hexA), b = parseHexColor(hexB);
  if (!a || !b) return 1;
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function tuneLightnessForContrast(h, s, startL, backgrounds, direction, minRatio = 4.8) {
  let l = startL;
  for (let i = 0; i < 80; i++) {
    const candidate = hslHex(h, s, l);
    if (backgrounds.every(bg => contrastRatio(candidate, bg) >= minRatio)) return { hex: candidate, l };
    l = Math.max(0.05, Math.min(0.95, l + direction * 0.015));
  }
  return { hex: hslHex(h, s, l), l };
}

export function systemThemeTokens(accentHex, dark) {
  const rgb = parseHexColor(accentHex) || parseHexColor(fallbackSystemAccent);
  const [h, s, l] = rgbToHsl(rgb);
  const ns = Math.min(s, 0.22);
  const accentS = Math.min(s, 0.75);

  const bg = dark ? hslHex(h, ns, 0.12) : hslHex(h, ns * 0.8, 0.94);
  const surface = dark ? hslHex(h, ns, 0.17) : hslHex(h, ns * 0.4, 0.99);
  const subtle = dark ? hslHex(h, ns, 0.15) : hslHex(h, ns * 0.7, 0.96);
  const text = dark ? hslHex(h, ns, 0.93) : hslHex(h, Math.min(s, 0.25), 0.18);
  const muted = dark ? hslHex(h, ns * 0.85, 0.73) : hslHex(h, Math.min(s, 0.2), 0.40);
  const border = dark ? hslHex(h, ns, 0.31) : hslHex(h, ns * 0.75, 0.83);
  const line = dark ? hslHex(h, ns, 0.26) : hslHex(h, ns * 0.65, 0.89);
  const borderStrong = dark ? hslHex(h, ns, 0.54) : hslHex(h, ns * 0.7, 0.62);
  const silver = dark ? hslHex(h, ns * 0.7, 0.78) : hslHex(h, ns * 0.4, 0.89);
  const tint = dark ? hslHex(h, Math.min(s, 0.38), 0.23) : hslHex(h, Math.min(s, 0.5), 0.92);
  const hover = dark ? hslHex(h, Math.min(s, 0.36), 0.25) : hslHex(h, Math.min(s, 0.46), 0.94);
  const lcd = dark ? hslHex(h, Math.min(ns, 0.16), 0.21) : hslHex(h, Math.min(ns, 0.16), 0.91);
  const lcdText = dark ? hslHex(h, Math.min(ns, 0.18), 0.82) : hslHex(h, Math.min(ns, 0.2), 0.34);
  const metal = hslHex(h, Math.min(s, 0.78), Math.max(0.36, Math.min(0.64, l)));

  const tunedAccent = tuneLightnessForContrast(
    h,
    accentS,
    dark ? Math.max(l, 0.66) : Math.min(l, 0.42),
    [surface, subtle],
    dark ? 1 : -1,
    4.8
  );
  const accent = tunedAccent.hex;
  const accentHover = hslHex(h, accentS, dark ? Math.min(0.92, tunedAccent.l + 0.08) : Math.max(0.16, tunedAccent.l - 0.07));

  const darkInk = hslHex(h, Math.min(s, 0.35), 0.13);
  const whiteInk = '#ffffff';
  const useDarkInk = contrastRatio(darkInk, accent) >= contrastRatio(whiteInk, accent);
  const accentInk = useDarkInk ? darkInk : whiteInk;
  const tunedPrimary = tuneLightnessForContrast(
    h,
    accentS,
    tunedAccent.l,
    [accentInk],
    useDarkInk ? 1 : -1,
    4.8
  );
  const primary = tunedPrimary.hex;
  const primaryHover = tuneLightnessForContrast(
    h,
    accentS,
    useDarkInk ? Math.min(0.92, tunedPrimary.l + 0.06) : Math.max(0.14, tunedPrimary.l - 0.06),
    [accentInk],
    useDarkInk ? 1 : -1,
    4.8
  ).hex;

  return {
    '--bg': bg,
    '--surface': surface,
    '--subtle': subtle,
    '--text': text,
    '--muted': muted,
    '--border': border,
    '--line': line,
    '--border-strong': borderStrong,
    '--silver': silver,
    '--accent': accent,
    '--accent-hover': accentHover,
    '--accent-ink': accentInk,
    '--primary': primary,
    '--primary-hover': primaryHover,
    '--metal': metal,
    '--tint': tint,
    '--hover': hover,
    '--focus': accent,
    '--lcd': lcd,
    '--lcd-text': lcdText
  };
}

export function normalizeAppearance(value) {
  return {
    palette: palettes.some(p => p.id === value?.palette) ? value.palette : defaultAppearance.palette,
    mode: ['system', 'light', 'dark'].includes(value?.mode) ? value.mode : defaultAppearance.mode
  };
}

export function readAppearance() {
  try { return normalizeAppearance(JSON.parse(globalThis.localStorage.getItem(storageKey))); }
  catch { return { ...defaultAppearance }; }
}

export function saveAppearance(value) {
  try { globalThis.localStorage.setItem(storageKey, JSON.stringify(normalizeAppearance(value))); return true; }
  catch { return false; }
}

export function applyAppearance(value, root, systemDark, systemAccent = null) {
  const { palette, mode } = normalizeAppearance(value);
  const dark = mode === 'system' ? Boolean(systemDark) : mode === 'dark';
  root.dataset.palette = palette;
  root.dataset.colorScheme = dark ? 'dark' : 'light';
  if (!root.style?.setProperty || !root.style?.removeProperty) return;
  const swatch = parseHexColor(systemAccent) ? rgbToHex(parseHexColor(systemAccent)) : fallbackSystemAccent;
  root.style.setProperty('--system-swatch', swatch);
  if (palette === 'system') {
    const tokens = systemThemeTokens(swatch, dark);
    for (const [name, color] of Object.entries(tokens)) root.style.setProperty(name, color);
  } else {
    for (const name of SYSTEM_TOKEN_NAMES) root.style.removeProperty(name);
  }
}
