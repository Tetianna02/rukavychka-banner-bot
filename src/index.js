import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BannerBot } from './bot.js';
import { TelegramClient } from './telegram.js';
import { StateStore } from './storage.js';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error('Додайте TELEGRAM_BOT_TOKEN у ВПbot/.env або змінні середовища. Токен не записуйте в код.');
  process.exitCode = 1;
} else {
  const telegram = new TelegramClient(token);
  const storage = new StateStore();
  const bot = new BannerBot(telegram, { storage });
  let offset = 0, running = true;
  process.on('SIGINT', () => { running = false; });
  process.on('SIGTERM', () => { running = false; });
  try {
    bot.restore(await storage.load());
    const me = await telegram.getMe();
    console.log(`Бот @${me.username} запущено. Натисніть Ctrl+C для зупинки.`);
    await telegram.setMyCommands([
      { command: 'start', description: 'Головне меню' },
      { command: 'new', description: 'Створити банер' },
      { command: 'drafts', description: 'Мої чернетки' },
      { command: 'style', description: 'Мій стиль' },
      { command: 'cancel', description: 'Скасувати створення' },
      { command: 'help', description: 'Як користуватися ботом' }
    ]);
    while (running) {
      try {
        const updates = await telegram.getUpdates(offset);
        for (const update of updates) {
          try { await bot.handle(update); }
          catch (error) {
            console.error('Помилка обробки:', error.message);
            const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
            if (chatId) await telegram.sendMessage(chatId, 'Не вдалося виконати дію. Спробуйте ще раз або натисніть /new.');
          }
          offset = update.update_id + 1;
        }
      } catch (error) {
        console.error('Зв’язок із Telegram:', error.message);
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
  } catch (error) {
    console.error('Не вдалося запустити бота:', error.message);
    process.exitCode = 1;
  }
}

