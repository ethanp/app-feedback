import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Feedback on disk, one folder each: `<id>/feedback.json`, plus
 * `<id>/screenshot.png` when one was sent. A folder without feedback.json is a
 * save that never finished and does not count as feedback.
 */
export class FeedbackStore {
  constructor(root) {
    this.root = root;
  }

  /** Keeps the first save of an id, so a sender that missed the reply can send again. */
  async save(feedback, screenshot) {
    if (await this.find(feedback.id)) return;
    await mkdir(join(this.root, feedback.id), { recursive: true });
    if (screenshot) await writeFile(this.#screenshotPath(feedback.id), screenshot);
    await this.#write(feedback);
  }

  /** Oldest first. */
  async all() {
    const folders = await readdir(this.root, { withFileTypes: true });
    const found = await Promise.all(
      folders.filter((entry) => entry.isDirectory()).map((entry) => this.find(entry.name)),
    );
    return found.filter(Boolean).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  }

  async find(id) {
    const json = await readOrNull(join(this.root, id, 'feedback.json'));
    return json && JSON.parse(json);
  }

  screenshotOf(id) {
    return readOrNull(this.#screenshotPath(id));
  }

  /**
   * Marks work on it as begun, now. Starting again moves the time, since the
   * session that started it before may have been abandoned.
   */
  start(id) {
    return this.#update(id, { startedAt: new Date().toISOString() });
  }

  resolve(id, resolution) {
    return this.#update(id, { resolvedAt: new Date().toISOString(), resolution });
  }

  /** The feedback as changed, or null when there is none with that id. */
  async #update(id, changes) {
    const feedback = await this.find(id);
    if (!feedback) return null;
    const updated = { ...feedback, ...changes };
    await this.#write(updated);
    return updated;
  }

  #screenshotPath(id) {
    return join(this.root, id, 'screenshot.png');
  }

  async #write(feedback) {
    const path = join(this.root, feedback.id, 'feedback.json');
    // Renamed into place so a crash mid-write cannot leave half a file.
    await writeFile(`${path}.partial`, JSON.stringify(feedback, null, 2));
    await rename(`${path}.partial`, path);
  }
}

async function readOrNull(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
