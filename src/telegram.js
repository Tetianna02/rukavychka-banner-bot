export class TelegramClient {
  constructor(token, { baseUrl = 'https://api.telegram.org' } = {}) {
    if (!token) throw new Error('TELEGRAM_BOT_TOKEN не задано.');
    this.token = token;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async request(method, payload = {}, { timeout = 35000 } = {}) {
    const form = payload instanceof FormData;
    let response;
    try {
      response = await fetch(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: form ? undefined : { 'content-type': 'application/json' },
        body: form ? payload : JSON.stringify(payload),
        signal: AbortSignal.timeout(timeout)
      });
    } catch {
      throw new Error('Не вдалося зв’язатися з Telegram. Перевірте інтернет і спробуйте ще раз.');
    }
    let result;
    try { result = await response.json(); }
    catch { throw new Error('Telegram повернув неочікувану відповідь.'); }
    if (!response.ok || !result.ok) throw new Error(`Telegram API ${result.error_code || response.status}: ${result.description || 'помилка запиту'}`);
    return result.result;
  }

  getMe() { return this.request('getMe'); }
  getUpdates(offset) { return this.request('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, { timeout: 35000 }); }
  setMyCommands(commands) { return this.request('setMyCommands', { commands }); }
  sendMessage(chatId, text, keyboard) { return this.request('sendMessage', { chat_id: chatId, text, reply_markup: keyboard }); }
  editMessageText(chatId, messageId, text, keyboard) { return this.request('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup: keyboard }); }
  answerCallbackQuery(id, text) { return this.request('answerCallbackQuery', { callback_query_id: id, text }); }

  async sendFile(method, chatId, bytes, filename, caption, keyboard) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append(method === 'sendPhoto' ? 'photo' : 'document', new Blob([bytes], { type: 'image/png' }), filename);
    if (caption) form.append('caption', caption);
    if (keyboard) form.append('reply_markup', JSON.stringify(keyboard));
    return this.request(method, form, { timeout: 60000 });
  }

  sendPhoto(chatId, bytes, caption, keyboard) { return this.sendFile('sendPhoto', chatId, bytes, 'preview.png', caption, keyboard); }
  sendDocument(chatId, bytes, filename, caption) { return this.sendFile('sendDocument', chatId, bytes, filename, caption); }

  async downloadFile(fileId) {
    const file = await this.request('getFile', { file_id: fileId });
    if (!file.file_path) throw new Error('Telegram не повернув шлях до фото.');
    let response;
    try { response = await fetch(`${this.baseUrl}/file/bot${this.token}/${file.file_path}`, { signal: AbortSignal.timeout(30000) }); }
    catch { throw new Error('Не вдалося завантажити фото з Telegram.'); }
    if (!response.ok) throw new Error('Telegram не надав фото для банера.');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 10 * 1024 * 1024) throw new Error('Фото завелике. Максимум 10 МБ.');
    return bytes;
  }
}

