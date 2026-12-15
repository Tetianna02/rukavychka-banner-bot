import sharp from 'sharp';
import { readFile } from 'node:fs/promises';
import { FORMATS, TEMPLATES, renderBanner } from './renderer.js';

const STICKERS = Object.freeze({ none: 'Без наліпки', hit: 'ХІТ', new: 'НОВИНКА', today: 'ЛИШЕ СЬОГОДНІ', delivery: 'БЕЗКОШТОВНА ДОСТАВКА' });
const PALETTES = Object.freeze({ orange: { primary: '#FF6900', accent: '#FFC900' }, green: { primary: '#2F6848', accent: '#B4DC91' }, red: { primary: '#C92F3C', accent: '#FFD8DD' }, blue: { primary: '#19579E', accent: '#F9CF3D' } });

const button = (label, action) => ({ text: label, callback_data: action });
const keyboard = rows => ({ inline_keyboard: rows });
const navigation = (back = true) => back ? [button('← Назад', 'back'), button('Скасувати', 'cancel')] : [button('Скасувати', 'cancel')];
const stepNumber = phase => phase === 'template' ? 1 : phase === 'format' ? 2 : phase === 'preview' ? 4 : phase.startsWith('edit-') ? 4 : 3;
const stepLabel = phase => `Крок ${stepNumber(phase)} із 5`;
const parsePrice = text => {
  const value = Number(String(text).trim().replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(value) ? value : null;
};
const safeName = value => String(value || '').trim().slice(0, 80);
const cloneDraft = session => ({
  template: session.template, format: session.format, name: session.name, headline: session.headline,
  oldPrice: session.oldPrice, newPrice: session.newPrice, period: session.period,
  photoFileId: session.photoFileId || null, photoTemplate: session.photoTemplate || session.template, brand: session.brand || null,
  sticker: session.sticker || 'none', qrUrl: session.qrUrl || null
});

function headlineChoices(session) {
  const name = session.name || 'товар';
  const variants = {
    sale: ['АКЦІЯ ТИЖНЯ', 'ВИГІДНА ПРОПОЗИЦІЯ', `${name} ЗІ ЗНИЖКОЮ`, 'ЗАОЩАДЖУЙ СЬОГОДНІ'],
    new: ['НОВИНКА', 'ЗУСТРІЧАЙТЕ НОВИНКУ', `НОВИНКА: ${name}`, 'ЧАС СПРОБУВАТИ НОВЕ'],
    discount: ['ЗНИЖКА', 'ЦІНА, ЯКА ТІШИТЬ', `${name} ВИГІДНІШЕ`, 'СПЕЦІАЛЬНА ЦІНА'],
    opening: ['ВІДКРИТТЯ МАГАЗИНУ', 'МИ ВІДКРИЛИСЯ!', `ЗАВІТАЙТЕ ПО ${name}`, 'НОВЕ МІСЦЕ ДЛЯ ПОКУПОК']
  };
  return variants[session.template] || variants.sale;
}

export class BannerBot {
  constructor(telegram, { renderer = renderBanner, storage = null } = {}) {
    this.telegram = telegram;
    this.renderer = renderer;
    this.storage = storage;
    this.sessions = new Map();
    this.drafts = new Map();
    this.brands = new Map();
    this.stylePending = new Map();
    this.photoCache = new Map();
    this.nextDraftId = 1;
  }

  restore(state) {
    this.drafts = new Map((state.drafts || []).filter(([chatId, items]) => Array.isArray(items)).map(([chatId, items]) => [Number(chatId), items.slice(0, 8)]));
    this.brands = new Map((state.brands || []).map(([chatId, style]) => [Number(chatId), style]));
    const highestId = [...this.drafts.values()].flat().reduce((highest, draft) => Math.max(highest, Number(draft.id) || 0), 0);
    this.nextDraftId = Math.max(highestId + 1, Number(state.nextDraftId) || 1);
  }

  async persist() {
    if (this.storage) await this.storage.save({ drafts: [...this.drafts], brands: [...this.brands], nextDraftId: this.nextDraftId });
  }

  async handle(update) {
    if (update.callback_query) return this.onCallback(update.callback_query);
    if (update.message) return this.onMessage(update.message);
  }

  async say(chatId, text, buttons, origin) {
    const markup = buttons ? keyboard(buttons) : undefined;
    if (origin?.message?.text) {
      try { return await this.telegram.editMessageText(chatId, origin.message.message_id, text, markup); }
      catch { /* Фото або старе повідомлення не завжди можна змінити. */ }
    }
    return this.telegram.sendMessage(chatId, text, markup);
  }

  async welcome(chatId, origin) {
    return this.say(chatId,
      '👋 Вітаю! Я допоможу створити рекламний банер для «Рукавички». Оберіть шаблон, введіть дані товару й отримайте готовий PNG.\n\nЧернетки та стиль зберігаються на цьому комп’ютері.',
      [[button('🎨 Створити банер', 'start')], [button('📁 Мої чернетки', 'drafts'), button('🎨 Мій стиль', 'style')], [button('ℹ️ Як працює бот', 'help')]], origin);
  }

  async help(chatId, origin) {
    return this.say(chatId,
      '1. Оберіть шаблон і формат.\n2. Введіть назву, заголовок, стару й нову ціну та період. Фото можна надіслати або взяти із шаблону.\n3. У прев’ю можна змінити дані, наліпку, кольори й QR-код, порівняти три шаблони.\n4. Завантажте один PNG або одразу три формати. Чернетки залишаться після перезапуску.\n\nКоманди: /new, /drafts, /style, /cancel, /help. Ціни вводьте в гривнях, наприклад 199,00.',
      [[button('Створити банер', 'start')], [button('← Меню', 'menu')]], origin);
  }

  newSession(chatId) {
    this.stylePending.delete(chatId);
    const session = { phase: 'template', template: null, format: null, name: '', headline: '', oldPrice: null, newPrice: null, period: '', photoFileId: null, photoTemplate: null, brand: { ...(this.brands.get(chatId) || {}) }, sticker: 'none', qrUrl: null, draftId: null };
    this.sessions.set(chatId, session);
    return session;
  }

  async prompt(chatId, session, origin) {
    const phase = session.phase, label = stepLabel(phase);
    if (phase === 'template') return this.say(chatId, `${label} — оберіть шаблон банера:`, [
      [button('🟠 Акція', 'tpl:sale'), button('🟢 Новинка', 'tpl:new')],
      [button('🟡 Знижка', 'tpl:discount'), button('🏪 Відкриття', 'tpl:opening')], navigation(false)
    ], origin);
    if (phase === 'format') return this.say(chatId, `${label} — оберіть розмір банера:`, [
      ...Object.entries(FORMATS).map(([key, value]) => [button(value.label, `fmt:${key}`)]), navigation()
    ], origin);
    if (phase === 'headline') {
      const choices = headlineChoices(session);
      return this.say(chatId, `${label} — оберіть готовий заголовок або надішліть свій текст:`, [
        ...choices.map((value, index) => [button(value.slice(0, 40), `head:${index}`)]), navigation()
      ], origin);
    }
    const prompts = {
      name: 'Надішліть назву товару (до 80 символів).',
      oldPrice: 'Надішліть стару ціну в гривнях, наприклад 199,00.',
      newPrice: `Надішліть нову ціну. Вона не може перевищувати ${session.oldPrice} грн.`,
      period: 'Надішліть період акції, наприклад 23–29 листопада.',
      photo: 'Надішліть фото товару (до 10 МБ) або використайте фото шаблону.',
      'edit-name': 'Надішліть нову назву товару.',
      'edit-headline': 'Надішліть новий заголовок (до 60 символів).',
      'edit-oldPrice': `Надішліть стару ціну (не менше ${session.newPrice} грн).`,
      'edit-price': `Надішліть нову ціну (не більше ${session.oldPrice} грн).`,
      'edit-photo': 'Надішліть інше фото товару (до 10 МБ).',
      'edit-period': 'Надішліть новий період акції.',
      'edit-qr': 'Надішліть повне посилання на товар або магазин (https://…).'
    };
    if (phase === 'preview') return this.preview(chatId, session);
    const rows = phase === 'photo' ? [[button('Фото шаблону', 'photo:skip')], navigation()]
      : phase === 'edit-qr' ? [[button('Прибрати QR-код', 'qr:remove')], navigation()]
      : [navigation()];
    return this.say(chatId, `${label} — ${prompts[phase] || 'Продовжуйте створення банера.'}`, rows, origin);
  }

  async bytesFor(fileId) {
    if (!fileId) return undefined;
    if (!this.photoCache.has(fileId)) {
      const bytes = await this.telegram.downloadFile(fileId);
      this.photoCache.set(fileId, bytes);
      if (this.photoCache.size > 12) this.photoCache.delete(this.photoCache.keys().next().value);
    }
    return this.photoCache.get(fileId);
  }

  async render(session, format = session.format, template = session.template, photoOverride) {
    const brand = session.brand ? { ...session.brand, logoBuffer: await this.bytesFor(session.brand.logoFileId) } : undefined;
    const templatePhoto = !session.photoFileId && session.photoTemplate && session.photoTemplate !== template
      ? await readFile(new URL(`../assets/${TEMPLATES[session.photoTemplate].photo}`, import.meta.url)) : undefined;
    return this.renderer({ ...cloneDraft(session), template, format, brand, photoBuffer: photoOverride || await this.bytesFor(session.photoFileId) || templatePhoto });
  }

  async showStickers(chatId, session, origin) {
    return this.say(chatId, `Оберіть наліпку для банера. Зараз: ${STICKERS[session.sticker] || STICKERS.none}.`, [
      [button('Без наліпки', 'sticker:none'), button('🔥 ХІТ', 'sticker:hit')],
      [button('✨ НОВИНКА', 'sticker:new'), button('⏰ Лише сьогодні', 'sticker:today')],
      [button('🚚 Безкоштовна доставка', 'sticker:delivery')],
      [button('← До банера', 'preview')]
    ], origin);
  }

  async compare(chatId, session) {
    const templates = [session.template, ...Object.keys(TEMPLATES).filter(key => key !== session.template)].slice(0, 3);
    const sourcePhoto = session.photoFileId ? undefined : await readFile(new URL(`../assets/${TEMPLATES[session.template].photo}`, import.meta.url));
    const imageHeight = session.format === 'story' ? 480 : session.format === 'banner' ? 173 : 330;
    const previews = await Promise.all(templates.map(async (template, index) => ({
      input: await sharp(await this.render(session, session.format, template, sourcePhoto)).resize(330, imageHeight, { fit: 'contain', background: '#ffffff' }).png().toBuffer(),
      left: 20 + index * 350, top: 70
    })));
    const height = imageHeight + 100;
    const labels = Buffer.from(`<svg width="1080" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect width="1080" height="${height}" fill="#f3f4f6"/>${templates.map((key, index) => `<text x="${35 + index * 350}" y="43" font-family="Arial,sans-serif" font-size="25" font-weight="700" fill="#212121">${TEMPLATES[key].label}</text>`).join('')}</svg>`);
    const collage = await sharp(labels).composite(previews).png().toBuffer();
    return this.telegram.sendPhoto(chatId, collage, 'Той самий товар у трьох шаблонах. Оберіть варіант, який подобається.', keyboard([
      templates.map(key => button(TEMPLATES[key].label, `choose:${key}`)),
      [button('← До банера', 'preview')]
    ]));
  }

  async showStyle(chatId, origin) {
    const style = this.brands.get(chatId) || {};
    const canPreview = this.sessions.get(chatId)?.phase === 'preview';
    return this.say(chatId, `🎨 Мій стиль\nФон: ${style.primary || 'колір шаблону'}\nАкцент: ${style.accent || 'колір шаблону'}\nКартка: ${style.panel || 'колір шаблону'}\nТекст заголовка: ${style.text || 'автоматично'}\nЛоготип: ${style.logoFileId ? 'збережено' : 'не додано'}\n\nЗміни зберігаються на цьому комп’ютері та застосовуються до поточного й нових банерів.`, [
      [button('🟠 Тепла', 'palette:orange'), button('🟢 Природна', 'palette:green')],
      [button('🔴 Яскрава', 'palette:red'), button('🔵 Синя', 'palette:blue')],
      [button('Колір фону', 'style:primary'), button('Колір акценту', 'style:accent')],
      [button('Колір картки', 'style:panel'), button('Колір заголовка', 'style:text')],
      [button('Додати логотип', 'style:logo'), button('Прибрати логотип', 'style:remove-logo')],
      [button('Скинути стиль', 'style:reset'), button('← Меню', 'menu')],
      ...(canPreview ? [[button('← До банера', 'preview')]] : [])
    ], origin);
  }

  async setBrand(chatId, change) {
    const style = { ...(this.brands.get(chatId) || {}), ...change };
    this.brands.set(chatId, style);
    const session = this.sessions.get(chatId);
    if (session) session.brand = { ...style };
    await this.persist();
  }

  async preview(chatId, session) {
    try {
      const png = await this.render(session);
      const percent = Math.round((session.oldPrice - session.newPrice) / session.oldPrice * 100);
      const controls = keyboard([
        [button('✏️ Назва', 'edit:name'), button('✍️ Заголовок', 'edit:headline')],
        [button('Стара ціна', 'edit:oldPrice'), button('Нова ціна', 'edit:price')],
        [button('🖼 Фото', 'edit:photo'), button('📅 Період', 'edit:period')],
        [button('🏷 Наліпка', 'stickers'), button('🔗 QR-код', 'edit:qr')],
        [button('🎨 Кольори', 'style'), button('🔍 Порівняти', 'compare')],
        [button('💾 Чернетка', 'draft:save')],
        [button('⬇️ Один PNG', 'export:one'), button('🗂 Три формати', 'export:all')],
        navigation()
      ]);
      return this.telegram.sendPhoto(chatId, png,
        `Крок 4 із 5 — перевірте банер\n${TEMPLATES[session.template].label} · ${FORMATS[session.format].label}\n${session.name}: ${session.oldPrice} → ${session.newPrice} грн (−${percent}%)`, controls);
    } catch (error) {
      session.phase = session.photoFileId ? 'photo' : 'name';
      await this.telegram.sendMessage(chatId, `Не вдалося створити прев’ю: ${error.message}`);
      return this.prompt(chatId, session);
    }
  }

  async export(chatId, session, all) {
    const formats = all ? Object.keys(FORMATS) : [session.format];
    for (const format of formats) {
      const png = await this.render(session, format);
      await this.telegram.sendDocument(chatId, png, `rukavychka-${session.template}-${format}.png`, `${TEMPLATES[session.template].label} · ${FORMATS[format].label}`);
    }
    return this.say(chatId, `Крок 5 із 5 — готово! ${all ? 'Три банери надіслано файлами PNG.' : 'Банер надіслано файлом PNG.'}\nМожна зберегти чернетку або створити новий банер.`, [
      [button('💾 Зберегти чернетку', 'draft:save')],
      [button('🎨 Новий банер', 'start'), button('← Назад до прев’ю', 'preview')],
      [button('Скасувати', 'cancel')]
    ]);
  }

  async showDrafts(chatId, origin) {
    const items = this.drafts.get(chatId) || [];
    if (!items.length) return this.say(chatId, 'Чернеток ще немає. Створіть банер і натисніть «Зберегти чернетку» під його прев’ю.', [
      [button('Створити банер', 'start')], [button('← Меню', 'menu')]
    ], origin);
    const rows = items.map(item => [button(`${TEMPLATES[item.template].label} · ${item.name}`.slice(0, 40), `draft:open:${item.id}`), button('🗑', `draft:delete:${item.id}`)]);
    rows.push([button('← Меню', 'menu')]);
    return this.say(chatId, '📁 Мої чернетки (до 8, лише до перезапуску бота):', rows, origin);
  }

  async onCallback(query) {
    const chatId = query.message?.chat?.id;
    if (!chatId || query.message.chat.type !== 'private') return this.telegram.answerCallbackQuery(query.id, 'Напишіть боту в особисті повідомлення.');
    await this.telegram.answerCallbackQuery(query.id);
    const action = query.data || '', session = this.sessions.get(chatId), origin = query;
    if (action === 'menu') { this.stylePending.delete(chatId);return this.welcome(chatId, origin); }
    if (action === 'help') return this.help(chatId, origin);
    if (action === 'style') { this.stylePending.delete(chatId);return this.showStyle(chatId, origin); }
    if (action.startsWith('palette:') && PALETTES[action.slice(8)]) {
      await this.setBrand(chatId, PALETTES[action.slice(8)]);
      return this.showStyle(chatId, origin);
    }
    if (action.startsWith('style:')) {
      const kind = action.slice(6);
      if (kind === 'reset') { this.brands.delete(chatId);this.stylePending.delete(chatId);const current = this.sessions.get(chatId);if (current) current.brand = null;await this.persist();return this.showStyle(chatId, origin); }
      if (kind === 'remove-logo') { await this.setBrand(chatId, { logoFileId: null });return this.showStyle(chatId, origin); }
      if (['primary', 'accent', 'panel', 'text', 'logo'].includes(kind)) {
        this.stylePending.set(chatId, kind);
        return this.say(chatId, kind === 'logo' ? 'Надішліть логотип PNG/JPEG/WebP до 5 МБ. Найкраще виглядає PNG із прозорим тлом.' : 'Надішліть колір у форматі #RRGGBB, наприклад #FF6900.', [[button('← До стилю', 'style')]], origin);
      }
    }
    if (action === 'start') return this.prompt(chatId, this.newSession(chatId), origin);
    if (action === 'cancel') { this.sessions.delete(chatId);this.stylePending.delete(chatId); return this.welcome(chatId, origin); }
    if (action === 'drafts') return this.showDrafts(chatId, origin);
    if (action.startsWith('draft:open:')) {
      const id = Number(action.split(':')[2]), item = (this.drafts.get(chatId) || []).find(draft => draft.id === id);
      if (!item) return this.say(chatId, 'Цю чернетку не знайдено.', [[button('Мої чернетки', 'drafts')]], origin);
      const restored = { ...cloneDraft(item), draftId: id, phase: 'preview' };
      this.sessions.set(chatId, restored);return this.preview(chatId, restored);
    }
    if (action.startsWith('draft:delete:')) {
      const id = Number(action.split(':')[2]);this.drafts.set(chatId, (this.drafts.get(chatId) || []).filter(item => item.id !== id));
      await this.persist();
      return this.showDrafts(chatId, origin);
    }
    if (!session) return this.welcome(chatId, origin);
    if (action === 'back') {
      const previous = { template: null, format: 'template', name: 'format', headline: 'name', oldPrice: 'headline', newPrice: 'oldPrice', period: 'newPrice', photo: 'period', preview: 'photo', 'edit-name': 'preview', 'edit-headline': 'preview', 'edit-oldPrice': 'preview', 'edit-price': 'preview', 'edit-photo': 'preview', 'edit-period': 'preview', 'edit-qr': 'preview' };
      if (!previous[session.phase]) { this.sessions.delete(chatId);return this.welcome(chatId, origin); }
      session.phase = previous[session.phase];return this.prompt(chatId, session, origin);
    }
    if (action.startsWith('tpl:') && session.phase === 'template') {
      const key = action.slice(4);if (!TEMPLATES[key]) return;
      session.template = key;session.photoTemplate = key;session.phase = 'format';return this.prompt(chatId, session, origin);
    }
    if (action.startsWith('fmt:') && session.phase === 'format') {
      const key = action.slice(4);if (!FORMATS[key]) return;
      session.format = key;session.phase = 'name';return this.prompt(chatId, session, origin);
    }
    if (action.startsWith('head:') && session.phase === 'headline') {
      const value = headlineChoices(session)[Number(action.slice(5))];if (!value) return;
      session.headline = value;session.phase = 'oldPrice';return this.prompt(chatId, session, origin);
    }
    if (action === 'photo:skip' && session.phase === 'photo') { session.photoFileId = null;session.phase = 'preview';return this.preview(chatId, session); }
    if (action === 'preview' && session.name && session.oldPrice !== null && session.newPrice !== null && session.period) { session.phase = 'preview';return this.preview(chatId, session); }
    if (action === 'stickers' && session.phase === 'preview') return this.showStickers(chatId, session, origin);
    if (action.startsWith('sticker:') && STICKERS[action.slice(8)] && session.phase === 'preview') {
      session.sticker = action.slice(8);return this.preview(chatId, session);
    }
    if (action === 'qr:remove' && session.phase === 'edit-qr') { session.qrUrl = null;session.phase = 'preview';return this.preview(chatId, session); }
    if (action === 'compare' && session.phase === 'preview') return this.compare(chatId, session);
    if (action.startsWith('choose:') && TEMPLATES[action.slice(7)] && session.phase === 'preview') {
      session.template = action.slice(7);return this.preview(chatId, session);
    }
    if (action.startsWith('edit:') && session.phase === 'preview') {
      const kind = action.slice(5);if (!['name', 'headline', 'oldPrice', 'price', 'photo', 'period', 'qr'].includes(kind)) return;
      session.phase = `edit-${kind}`;return this.prompt(chatId, session, origin);
    }
    if (action === 'draft:save' && session.name && session.oldPrice !== null) {
      const items = this.drafts.get(chatId) || [], payload = cloneDraft(session);
      if (session.draftId && items.some(item => item.id === session.draftId)) {
        const existing = items.find(item => item.id === session.draftId);
        if (existing) Object.assign(existing, payload);
      } else {
        const id = this.nextDraftId++;session.draftId = id;items.unshift({ id, ...payload });items.length = Math.min(items.length, 8);
      }
      this.drafts.set(chatId, items);
      await this.persist();
      return this.say(chatId, 'Чернетку збережено. Її можна знайти через /drafts, відкрити й змінити ціну або фото.', [
        [button('📁 Мої чернетки', 'drafts'), button('← До прев’ю', 'preview')]
      ], origin);
    }
    if (action.startsWith('export:') && session.phase === 'preview') return this.export(chatId, session, action === 'export:all');
    return this.prompt(chatId, session, origin);
  }

  async onMessage(message) {
    const chatId = message.chat?.id;
    if (!chatId || message.chat.type !== 'private') return;
    const content = String(message.text || '').trim();
    if (content === '/start') { this.sessions.delete(chatId);this.stylePending.delete(chatId);return this.welcome(chatId); }
    if (content === '/new') return this.prompt(chatId, this.newSession(chatId));
    if (content === '/drafts') return this.showDrafts(chatId);
    if (content === '/style') { this.stylePending.delete(chatId);return this.showStyle(chatId); }
    if (content === '/help') return this.help(chatId);
    if (content === '/cancel') { this.sessions.delete(chatId);this.stylePending.delete(chatId);return this.welcome(chatId); }
    const styleKind = this.stylePending.get(chatId);
    if (styleKind) {
      if (styleKind === 'logo') {
        const photo = message.photo?.at(-1), document = message.document;
        const file = photo || (document && /^image\/(png|jpeg|webp)$/.test(document.mime_type || '') ? document : null);
        if (!file || (file.file_size || 0) > 5 * 1024 * 1024) return this.telegram.sendMessage(chatId, 'Надішліть зображення PNG/JPEG/WebP до 5 МБ.');
        await this.setBrand(chatId, { logoFileId: file.file_id });
      } else {
        if (!/^#[0-9a-f]{6}$/i.test(content)) return this.telegram.sendMessage(chatId, 'Колір має виглядати так: #FF6900. Спробуйте ще раз.');
        await this.setBrand(chatId, { [styleKind]: content.toUpperCase() });
      }
      this.stylePending.delete(chatId);
      return this.showStyle(chatId);
    }
    const session = this.sessions.get(chatId);
    if (!session) return this.welcome(chatId);
    const phase = session.phase;
    if (phase === 'photo' || phase === 'edit-photo') {
      const photo = message.photo?.at(-1), document = message.document;
      const file = photo || (document && /^image\/(png|jpeg|webp)$/.test(document.mime_type || '') ? document : null);
      if (!file) return this.telegram.sendMessage(chatId, 'Надішліть фото як зображення або файл PNG/JPEG/WebP до 10 МБ.');
      if ((file.file_size || 0) > 10 * 1024 * 1024) return this.telegram.sendMessage(chatId, 'Фото завелике. Оберіть файл до 10 МБ.');
      session.photoFileId = file.file_id;session.phase = 'preview';return this.preview(chatId, session);
    }
    if (!content) return this.telegram.sendMessage(chatId, 'Надішліть текст для цього кроку.');
    if (phase === 'name' || phase === 'edit-name') {
      if (content.length > 80 || content.length < 2) return this.telegram.sendMessage(chatId, 'Назва має містити від 2 до 80 символів. Спробуйте ще раз.');
      session.name = safeName(content);session.phase = phase === 'edit-name' ? 'preview' : 'headline';
    } else if (phase === 'headline' || phase === 'edit-headline') {
      if (content.length > 60 || content.length < 3) return this.telegram.sendMessage(chatId, 'Заголовок має містити від 3 до 60 символів.');
      session.headline = content;session.phase = phase === 'edit-headline' ? 'preview' : 'oldPrice';
    } else if (phase === 'oldPrice' || phase === 'edit-oldPrice') {
      const value = parsePrice(content);if (value === null || value <= 0 || value > 1_000_000) return this.telegram.sendMessage(chatId, 'Введіть стару ціну від 0,01 до 1 000 000 грн.');
      if (phase === 'edit-oldPrice' && value < session.newPrice) return this.telegram.sendMessage(chatId, `Стара ціна не може бути меншою за нову (${session.newPrice} грн).`);
      session.oldPrice = value;session.phase = phase === 'edit-oldPrice' ? 'preview' : 'newPrice';
    } else if (phase === 'newPrice' || phase === 'edit-price') {
      const value = parsePrice(content);if (value === null || value < 0 || value > session.oldPrice) return this.telegram.sendMessage(chatId, `Введіть нову ціну від 0 до ${session.oldPrice} грн.`);
      session.newPrice = value;session.phase = phase === 'edit-price' ? 'preview' : 'period';
    } else if (phase === 'period' || phase === 'edit-period') {
      if (content.length > 60 || content.length < 3) return this.telegram.sendMessage(chatId, 'Період має містити від 3 до 60 символів.');
      session.period = content;session.phase = phase === 'edit-period' ? 'preview' : 'photo';
    } else if (phase === 'edit-qr') {
      let url;
      try { url = new URL(content); } catch { /* Повідомлення нижче пояснить потрібний формат. */ }
      if (!url || !['https:', 'http:'].includes(url.protocol) || !url.hostname.includes('.') || content.length > 250) {
        return this.telegram.sendMessage(chatId, 'Надішліть повне посилання до 250 символів, наприклад https://example.com/product.');
      }
      session.qrUrl = url.href;session.phase = 'preview';
    } else return this.prompt(chatId, session);
    return this.prompt(chatId, session);
  }
}

