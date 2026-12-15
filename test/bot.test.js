import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BannerBot } from '../src/bot.js';
import { FORMATS, TEMPLATES, renderBanner } from '../src/renderer.js';
import { StateStore } from '../src/storage.js';

class FakeTelegram {
  constructor() { this.messages = []; this.photos = []; this.documents = []; this.downloads = []; }
  answerCallbackQuery() { return Promise.resolve(true); }
  sendMessage(chatId, text, markup) { this.messages.push({ chatId, text, markup });return Promise.resolve({ message_id: this.messages.length }); }
  editMessageText(chatId, messageId, text, markup) { this.messages.push({ chatId, text, markup, edited: true });return Promise.resolve(true); }
  sendPhoto(chatId, bytes, caption, markup) { this.photos.push({ chatId, bytes, caption, markup });return Promise.resolve(true); }
  sendDocument(chatId, bytes, filename, caption) { this.documents.push({ chatId, bytes, filename, caption });return Promise.resolve(true); }
  downloadFile(fileId) { this.downloads.push(fileId);return Promise.resolve(Buffer.from('photo')); }
}

const chat = { id: 42, type: 'private' };
const callback = (data, id = String(Math.random())) => ({ callback_query: { id, data, message: { message_id: 1, chat, text: 'Попередній крок' } } });
const message = (text, extra = {}) => ({ message: { chat, text, ...extra } });

async function complete(bot) {
  await bot.handle(callback('start'));
  await bot.handle(callback('tpl:sale'));
  await bot.handle(callback('fmt:post'));
  await bot.handle(message('Кава мелена'));
  await bot.handle(callback('head:0'));
  await bot.handle(message('199,00'));
  await bot.handle(message('149,00'));
  await bot.handle(message('23–29 листопада'));
  await bot.handle(callback('photo:skip'));
}

test('повний сценарій одного банера, три формати й чернетка', async () => {
  const telegram = new FakeTelegram();
  const inputs = [];
  const bot = new BannerBot(telegram, { renderer: async input => { inputs.push(input);return Buffer.from('png'); } });
  await complete(bot);
  assert.equal(bot.sessions.get(42).phase, 'preview');
  assert.equal(telegram.photos.length, 1);
  assert.match(telegram.photos[0].caption, /−25%/);
  await bot.handle(callback('export:one'));
  assert.equal(telegram.documents.length, 1);
  assert.equal(telegram.documents[0].filename, 'rukavychka-sale-post.png');
  await bot.handle(callback('export:all'));
  assert.deepEqual(telegram.documents.slice(1).map(item => item.filename), ['rukavychka-sale-post.png', 'rukavychka-sale-story.png', 'rukavychka-sale-banner.png']);
  assert.deepEqual(inputs.slice(-3).map(item => item.format), ['post', 'story', 'banner']);
  await bot.handle(callback('draft:save'));
  assert.equal(bot.drafts.get(42).length, 1);
  const id = bot.drafts.get(42)[0].id;
  await bot.handle(callback(`draft:open:${id}`));
  await bot.handle(callback('edit:price'));
  await bot.handle(message('99'));
  assert.equal(bot.sessions.get(42).newPrice, 99);
  await bot.handle(callback('draft:save'));
  assert.equal(bot.drafts.get(42).length, 1);
  assert.equal(bot.drafts.get(42)[0].newPrice, 99);
});

test('неправильна ціна не змінює крок; назад і скасувати працюють', async () => {
  const telegram = new FakeTelegram(),bot = new BannerBot(telegram, { renderer: async () => Buffer.from('png') });
  await bot.handle(callback('start'));
  assert.match(telegram.messages.at(-1).text, /Крок 1 із 5/);
  await bot.handle(callback('tpl:new'));
  assert.match(telegram.messages.at(-1).text, /Крок 2 із 5/);
  await bot.handle(callback('fmt:story'));
  await bot.handle(callback('back'));
  assert.equal(bot.sessions.get(42).phase, 'format');
  await bot.handle(callback('fmt:story'));
  await bot.handle(message('Яблука'));
  await bot.handle(callback('head:0'));
  await bot.handle(message('100'));
  await bot.handle(message('120'));
  assert.equal(bot.sessions.get(42).phase, 'newPrice');
  assert.match(telegram.messages.at(-1).text, /від 0 до 100/);
  await bot.handle(callback('cancel'));
  assert.equal(bot.sessions.has(42), false);
});

test('фото можна замінити у збереженій чернетці', async () => {
  const telegram = new FakeTelegram(),bot = new BannerBot(telegram, { renderer: async () => Buffer.from('png') });
  await complete(bot);
  await bot.handle(callback('draft:save'));
  const id = bot.drafts.get(42)[0].id;
  await bot.handle(callback(`draft:open:${id}`));
  await bot.handle(callback('edit:photo'));
  await bot.handle(message(undefined, { photo: [{ file_id: 'photo-1', file_size: 1000 }] }));
  assert.equal(bot.sessions.get(42).photoFileId, 'photo-1');
  assert.deepEqual(telegram.downloads, ['photo-1']);
  await bot.handle(callback('draft:save'));
  assert.equal(bot.drafts.get(42)[0].photoFileId, 'photo-1');
});

test('власні кольори й логотип застосовуються до нового банера', async () => {
  const telegram = new FakeTelegram(),inputs = [];
  const bot = new BannerBot(telegram, { renderer: async input => { inputs.push(input);return Buffer.from('png'); } });
  await bot.handle(callback('style:primary'));
  await bot.handle(message('#114477'));
  await bot.handle(callback('style:accent'));
  await bot.handle(message('#ffcc00'));
  await bot.handle(callback('style:logo'));
  await bot.handle(message(undefined, { photo: [{ file_id: 'logo-1', file_size: 1000 }] }));
  await complete(bot);
  assert.equal(bot.brands.get(42).primary, '#114477'.toUpperCase());
  assert.equal(bot.brands.get(42).accent, '#FFCC00');
  assert.equal(bot.brands.get(42).logoFileId, 'logo-1');
  assert.equal(inputs.at(-1).brand.logoBuffer.toString(), 'photo');
  assert.deepEqual(telegram.downloads, ['logo-1']);
});

test('генератор повертає PNG правильних розмірів для всіх шаблонів і форматів', async () => {
  for (const template of Object.keys(TEMPLATES)) for (const format of Object.keys(FORMATS)) {
    const bytes = await renderBanner({ template, format, name: 'Тестовий товар', headline: 'Спеціальна пропозиція', oldPrice: 200, newPrice: 150, period: '1–7 грудня' });
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, FORMATS[format].width);
    assert.equal(meta.height, FORMATS[format].height);
  }
});

test('чернетки та палітра зберігаються після перезапуску', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'vpbot-state-'));
  try {
    const storage = new StateStore(directory);
    const bot = new BannerBot(new FakeTelegram(), { storage, renderer: async () => Buffer.from('png') });
    await complete(bot);
    await bot.handle(callback('palette:blue'));
    await bot.handle(callback('draft:save'));
    const restored = new BannerBot(new FakeTelegram(), { storage, renderer: async () => Buffer.from('png') });
    restored.restore(await storage.load());
    assert.equal(restored.drafts.get(42)[0].name, 'Кава мелена');
    assert.equal(restored.brands.get(42).primary, '#19579E');
    await restored.handle(callback('draft:open:1'));
    await restored.handle(callback('edit:headline'));
    await restored.handle(message('Кава дня'));
    await restored.handle(callback('draft:save'));
    assert.equal((await storage.load()).drafts[0][1][0].headline, 'Кава дня');
  } finally {
    await unlink(path.join(directory, 'state.json'));
    await rmdir(directory);
  }
});

test('швидке редагування, наліпка, QR і порівняння шаблонів', async () => {
  const telegram = new FakeTelegram();
  const bot = new BannerBot(telegram);
  await complete(bot);
  await bot.handle(callback('edit:oldPrice'));
  await bot.handle(message('249'));
  assert.equal(bot.sessions.get(42).oldPrice, 249);
  await bot.handle(callback('stickers'));
  await bot.handle(callback('sticker:hit'));
  assert.equal(bot.sessions.get(42).sticker, 'hit');
  await bot.handle(callback('edit:qr'));
  await bot.handle(message('https://example.com/coffee'));
  assert.equal(bot.sessions.get(42).qrUrl, 'https://example.com/coffee');
  await bot.handle(callback('compare'));
  assert.match(telegram.photos.at(-1).caption, /трьох шаблонах/);
  await bot.handle(callback('choose:new'));
  assert.equal(bot.sessions.get(42).template, 'new');
  const meta = await sharp(telegram.photos.at(-1).bytes).metadata();
  assert.equal(meta.width, 1080);
});

