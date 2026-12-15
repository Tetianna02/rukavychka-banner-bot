import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import sharp from 'sharp';
import QRCode from 'qrcode';

export const FORMATS = Object.freeze({
  post: { width: 1080, height: 1080, label: 'Допис · 1080 × 1080' },
  story: { width: 1080, height: 1920, label: 'Історія · 1080 × 1920' },
  banner: { width: 1200, height: 628, label: 'Банер · 1200 × 628' }
});

export const TEMPLATES = Object.freeze({
  sale: { label: 'Акція', bg: '#ff6900', light: '#fff0db', ink: '#302016', accent: '#ffc900', photo: 'coffee-product.png' },
  new: { label: 'Новинка', bg: '#2f6848', light: '#eef7e8', ink: '#1d382a', accent: '#b4dc91', photo: 'apple-product.png' },
  discount: { label: 'Знижка', bg: '#f8ce1f', light: '#fff9e4', ink: '#231c08', accent: '#ff6900', photo: 'cheese-product.png' },
  opening: { label: 'Відкриття', bg: '#e65b1c', light: '#fff0da', ink: '#302016', accent: '#ffca38', photo: 'store-opening.png' }
});

const assetRoot = fileURLToPath(new URL('../assets/', import.meta.url));
const escapeXml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const price = value => new Intl.NumberFormat('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value) + ' грн';
const luminance = hex => {
  const channels = hex.match(/[0-9a-f]{2}/gi)?.slice(0, 3).map(value => parseInt(value, 16) / 255) || [0, 0, 0];
  return channels.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
};
const blendWithWhite = (hex, amount) => {
  const channels = hex.match(/[0-9a-f]{2}/gi).slice(0, 3).map(value => parseInt(value, 16));
  return '#' + channels.map(value => Math.round(value + (255 - value) * amount).toString(16).padStart(2, '0')).join('');
};

function wrapWords(value, maxChars, maxLines = 3) {
  const words = String(value).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const chunks = word.match(new RegExp(`.{1,${maxChars}}`, 'gu')) || [word];
    for (const chunk of chunks) {
      if (line && (line + ' ' + chunk).length > maxChars) { lines.push(line); line = chunk; }
      else line = line ? line + ' ' + chunk : chunk;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…';
  }
  return lines;
}

function textLines(value, { x, y, width, size, color, weight = 700, maxLines = 2, lineHeight = 1.13, anchor = 'start', charFactor = .62, fit = false, minScale = .58 }) {
  let fittedSize = size;
  let maxChars = Math.max(5, Math.floor(width / (fittedSize * charFactor)));
  while (fit && fittedSize > Math.round(size * minScale) && wrapWords(value, maxChars, Number.MAX_SAFE_INTEGER).length > maxLines) {
    fittedSize -= 1;
    maxChars = Math.max(5, Math.floor(width / (fittedSize * charFactor)));
  }
  const lines = wrapWords(value, maxChars, maxLines);
  const spans = lines.map((line, index) => `<tspan x="${x}" dy="${index ? Math.round(fittedSize * lineHeight) : 0}">${escapeXml(line)}</tspan>`).join('');
  return `<text x="${x}" y="${y}" fill="${color}" font-family="Arial,DejaVu Sans,sans-serif" font-size="${fittedSize}" font-weight="${weight}" text-anchor="${anchor}">${spans}</text>`;
}

function layoutFor(format) {
  if (format === 'story') return {
    brand: { x: 88, y: 120, size: 46 }, headline: { x: 84, y: 245, width: 920, size: 100, maxLines: 2, lineHeight: 1.08 },
    photo: { x: 65, y: 490, width: 950, height: 800 }, badge: { x: 845, y: 490, r: 105 },
    info: { x: 105, y: 1425, width: 870, nameSize: 72, nameLines: 2, oldY: 1635, newY: 1740, newSize: 100, periodY: 1840 },
    panel: { x: 65, y: 1330, width: 950, height: 540, radius: 52 }
  };
  if (format === 'banner') return {
    brand: { x: 58, y: 60, size: 26 }, headline: { x: 55, y: 132, width: 510, size: 56, maxLines: 2, lineHeight: 1.08 },
    photo: { x: 650, y: 45, width: 500, height: 540 }, badge: { x: 650, y: 230, r: 68 },
    info: { x: 55, y: 330, width: 540, nameSize: 42, nameLines: 2, oldY: 435, newY: 510, newSize: 62, periodY: 572 },
    panel: { x: 30, y: 260, width: 575, height: 335, radius: 34 }
  };
  return {
    brand: { x: 72, y: 90, size: 34 }, headline: { x: 66, y: 175, width: 930, size: 82, maxLines: 2, lineHeight: 1.08 },
    photo: { x: 40, y: 405, width: 505, height: 625 }, badge: { x: 548, y: 425, r: 76 },
    info: { x: 590, y: 575, width: 435, nameSize: 56, nameLines: 2, oldY: 740, newY: 830, newSize: 69, periodY: 970 },
    panel: { x: 555, y: 405, width: 485, height: 625, radius: 46 }
  };
}

function svg(width, height, body) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`);
}

export async function renderBanner(input) {
  const format = FORMATS[input.format], theme = TEMPLATES[input.template];
  if (!format || !theme) throw new Error('Невідомий шаблон або формат.');
  const oldPrice = Number(input.oldPrice), newPrice = Number(input.newPrice);
  if (!Number.isFinite(oldPrice) || !Number.isFinite(newPrice) || oldPrice <= 0 || newPrice < 0 || newPrice > oldPrice) throw new Error('Ціни некоректні.');
  const { width, height } = format, l = layoutFor(input.format);
  const percent = Math.round((oldPrice - newPrice) / oldPrice * 100);
  const accent = /^#[0-9a-f]{6}$/i.test(input.brand?.accent || '') ? input.brand.accent : theme.accent;
  const main = /^#[0-9a-f]{6}$/i.test(input.brand?.primary || '') ? input.brand.primary : theme.bg;
  const panel = /^#[0-9a-f]{6}$/i.test(input.brand?.panel || '') ? input.brand.panel : theme.light;
  const dark = theme.ink;
  const brand = String(input.brand?.name || 'РУКАВИЧКА').slice(0, 32);
  const head = String(input.headline || theme.label.toUpperCase()).slice(0, 80);
  const name = String(input.name || 'Назва товару').slice(0, 120);
  const period = String(input.period || '').slice(0, 60);
  const lightText = /^#[0-9a-f]{6}$/i.test(input.brand?.text || '') ? input.brand.text : luminance(main) > .52 ? '#231c08' : '#ffffff';
  const panelInk = luminance(panel) > .42 ? dark : '#ffffff';
  const contrast = (left, right) => (Math.max(luminance(left), luminance(right)) + .05) / (Math.min(luminance(left), luminance(right)) + .05);
  const priceInk = contrast(main, panel) >= 3 ? main : contrast(accent, panel) >= 3 ? accent : panelInk;
  const badgeInk = luminance(accent) < .28 ? '#ffffff' : dark;
  const gradientEnd = input.brand?.primary ? blendWithWhite(main, .18) : theme.bg;
  const decoration = input.brand?.primary ? '#ffffff' : theme.light;
  const background = svg(width, height, `
    <defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="${main}"/><stop offset="1" stop-color="${gradientEnd}"/></linearGradient></defs>
    <rect width="${width}" height="${height}" fill="url(#bg)"/>
    <circle cx="${Math.round(width * .91)}" cy="${Math.round(height * .11)}" r="${Math.round(Math.min(width, height) * .23)}" fill="${decoration}" opacity=".18"/>
    <circle cx="${Math.round(width * .11)}" cy="${Math.round(height * .83)}" r="${Math.round(Math.min(width, height) * .3)}" fill="${decoration}" opacity=".12"/>
    <rect x="${l.panel.x}" y="${l.panel.y}" width="${l.panel.width}" height="${l.panel.height}" rx="${l.panel.radius}" fill="${panel}"/>
    <rect x="${l.photo.x}" y="${l.photo.y}" width="${l.photo.width}" height="${l.photo.height}" rx="34" fill="#ffffff"/>
  `);
  const photoBytes = input.photoBuffer || await readFile(path.join(assetRoot, theme.photo));
  const photo = await sharp(photoBytes, { limitInputPixels: 24_000_000 }).rotate().resize(l.photo.width - 20, l.photo.height - 20, { fit: 'contain', background: '#00000000', withoutEnlargement: true }).png().toBuffer();
  const photoMeta = await sharp(photo).metadata();
  const photoLeft = l.photo.x + Math.round((l.photo.width - photoMeta.width) / 2);
  const photoTop = l.photo.y + Math.round((l.photo.height - photoMeta.height) / 2);
  const badgeText = `−${percent}%`;
  const title = textLines(head.toUpperCase(), { ...l.headline, color: lightText, weight: 900, charFactor: .72, fit: true });
  const productName = textLines(name, { x: l.info.x, y: l.info.y, width: l.info.width, size: l.info.nameSize, maxLines: l.info.nameLines, color: panelInk, fit: true });
  const oldSize = Math.min(input.format === 'banner' ? 32 : 43, Math.floor(l.info.width / (price(oldPrice).length * .56)));
  const newSize = Math.min(l.info.newSize, Math.floor(l.info.width / (price(newPrice).length * .66)));
  const strikeWidth = Math.min(l.info.width, Math.round(oldSize * price(oldPrice).length * .52));
  const oldLabel = textLines(price(oldPrice), { x: l.info.x, y: l.info.oldY, width: l.info.width, size: oldSize, maxLines: 1, color: luminance(panel) > .42 ? '#6d6a64' : '#dddddd', weight: 400, charFactor: .56 });
  const newLabel = textLines(price(newPrice), { x: l.info.x, y: l.info.newY, width: l.info.width, size: newSize, maxLines: 1, color: priceInk, weight: 900, charFactor: .66 });
  const dateLabel = textLines(period, { x: l.info.x, y: l.info.periodY, width: l.info.width, size: input.format === 'banner' ? 28 : 40, maxLines: 1, color: panelInk, weight: 700, fit: true });
  const logoBytes = input.brand?.logoBuffer;
  const logoWidth = Math.round(l.brand.size * 1.35), logoHeight = Math.round(l.brand.size * 1.35);
  const brandX = l.brand.x + (logoBytes ? logoWidth + 14 : 0);
  const stickerLabels = { hit: 'ХІТ', new: 'НОВИНКА', today: 'ЛИШЕ СЬОГОДНІ', delivery: 'БЕЗКОШТОВНА ДОСТАВКА' };
  const sticker = stickerLabels[input.sticker] || null;
  const stickerSize = input.format === 'story' ? 34 : input.format === 'banner' ? 22 : 28;
  const stickerHeight = input.format === 'story' ? 68 : input.format === 'banner' ? 42 : 52;
  const stickerWidth = sticker ? Math.min(l.photo.width - 35, Math.round(sticker.length * stickerSize * .66 + 40)) : 0;
  const stickerX = l.photo.x + 22, stickerY = l.photo.y + 22;
  const foreground = svg(width, height, `
    ${textLines(brand, { ...l.brand, x: brandX, width: width * .65 - (brandX - l.brand.x), color: lightText, weight: 800, maxLines: 1 })}
    ${title}
    <circle cx="${l.badge.x}" cy="${l.badge.y}" r="${l.badge.r}" fill="${accent}" stroke="#ffffff" stroke-width="7"/>
    <text x="${l.badge.x}" y="${l.badge.y + Math.round(l.badge.r * .25)}" fill="${badgeInk}" font-family="Arial,DejaVu Sans,sans-serif" font-size="${Math.round(l.badge.r * .58)}" font-weight="900" text-anchor="middle">${escapeXml(badgeText)}</text>
    ${productName}${oldLabel}${newLabel}${dateLabel}
    <line x1="${l.info.x}" y1="${l.info.oldY - 15}" x2="${l.info.x + strikeWidth}" y2="${l.info.oldY - 15}" stroke="#e73335" stroke-width="5"/>
    ${sticker ? `<rect x="${stickerX}" y="${stickerY}" width="${stickerWidth}" height="${stickerHeight}" rx="${Math.round(stickerHeight / 2)}" fill="${accent}"/><text x="${stickerX + 20}" y="${stickerY + Math.round(stickerHeight * .7)}" fill="${badgeInk}" font-family="Arial,DejaVu Sans,sans-serif" font-size="${stickerSize}" font-weight="800">${sticker}</text>` : ''}
  `);
  const overlays = [{ input: photo, left: photoLeft, top: photoTop }];
  if (input.qrUrl) {
    const qrSize = input.format === 'story' ? 190 : input.format === 'banner' ? 112 : 142;
    const qr = await QRCode.toBuffer(input.qrUrl, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: qrSize, color: { dark: '#171717', light: '#ffffff' } });
    overlays.push({ input: qr, left: l.photo.x + l.photo.width - qrSize - 20, top: l.photo.y + l.photo.height - qrSize - 20 });
  }
  overlays.push({ input: foreground, left: 0, top: 0 });
  if (logoBytes) {
    const logo = await sharp(logoBytes, { limitInputPixels: 8_000_000 }).rotate().resize(logoWidth, logoHeight, { fit: 'contain', background: '#00000000' }).png().toBuffer();
    overlays.push({ input: logo, left: l.brand.x, top: Math.max(0, l.brand.y - logoHeight + 8) });
  }
  return sharp(background).composite(overlays).png().toBuffer();
}

