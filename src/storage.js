import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const defaultDirectory = fileURLToPath(new URL('../data/', import.meta.url));

export class StateStore {
  constructor(directory = defaultDirectory) {
    this.directory = directory;
    this.file = path.join(directory, 'state.json');
  }

  async load() {
    try {
      const state = JSON.parse(await readFile(this.file, 'utf8'));
      if (!state || !Array.isArray(state.drafts) || !Array.isArray(state.brands)) throw new Error('невірна структура');
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return { drafts: [], brands: [], nextDraftId: 1 };
      throw new Error(`Не вдалося прочитати чернетки з ${this.file}: ${error.message}`);
    }
  }

  async save(state) {
    await mkdir(this.directory, { recursive: true });
    const temporary = `${this.file}.tmp`;
    await writeFile(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, this.file);
  }
}

