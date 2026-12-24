import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Feedback on disk, one folder each: `<id>/feedback.json`, plus
 * `<id>/screenshot.png` when one was sent and `<id>/marked_screenshot.png` when
 * the user marked it. A folder without feedback.json is a
 * save that never finished and does not count as feedback.
 */
export class FeedbackStore {
  // Settles when the latest change has been written.
  #changes = Promise.resolve();

  constructor(root) {
    this.root = root;
  }

  /** Keeps the first save of an id, so a sender that missed the reply can send again. */
  async save(feedback, screenshot, markedScreenshot) {
    if (await this.find(feedback.id)) return;
    await mkdir(join(this.root, feedback.id), { recursive: true });
    if (screenshot) await writeFile(this.#screenshotPath(feedback.id), screenshot);
    if (markedScreenshot) await writeFile(this.#markedScreenshotPath(feedback.id), markedScreenshot);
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

  markedScreenshotOf(id) {
    return readOrNull(this.#markedScreenshotPath(id));
  }

  /**
   * Marks work on it as begun, now. Starting again moves the time, since the
   * session that started it before may have been abandoned.
   */
  start(id) {
    return this.#update(id, () => ({ startedAt: new Date().toISOString(), progress: undefined }));
  }

  /** What the session on it reports. What is left out stays as it was. */
  progress(id, { stage, step, note }) {
    return this.#update(id, ({ progress }) => ({
      progress: {
        stage: stage ?? progress?.stage ?? 'reading',
        step,
        note: note ?? progress?.note,
        updatedAt: new Date().toISOString(),
      },
    }));
  }

  /**
   * Closes it with what was done. `pictures` holds optional `before` and `after`
   * PNGs of the fix. Resolving again rewrites the note and any picture given, and
   * keeps when it was first resolved.
   */
  async resolve(id, resolution, { before, after } = {}) {
    if (!(await this.find(id))) return null;
    if (before) await writeFile(this.#fixScreenshotPath(id, 'before'), before);
    if (after) await writeFile(this.#fixScreenshotPath(id, 'after'), after);
    return this.#update(id, ({ resolvedAt }) => ({
      resolvedAt: resolvedAt ?? new Date().toISOString(),
      resolution,
      ...(before ? { hasBeforeScreenshot: true } : {}),
      ...(after ? { hasAfterScreenshot: true } : {}),
    }));
  }

  /** @param {'before' | 'after'} moment */
  fixScreenshotOf(id, moment) {
    return readOrNull(this.#fixScreenshotPath(id, moment));
  }

  /**
   * The feedback as changed, or null when there is none with that id. One change
   * at a time, so a progress report cannot write over a resolve.
   */
  #update(id, changesTo) {
    const change = this.#changes.then(async () => {
      const feedback = await this.find(id);
      if (!feedback) return null;
      const updated = { ...feedback, ...changesTo(feedback) };
      await this.#write(updated);
      return updated;
    });
    this.#changes = change.catch(() => {});
    return change;
  }

  #screenshotPath(id) {
    return join(this.root, id, 'screenshot.png');
  }

  #markedScreenshotPath(id) {
    return join(this.root, id, 'marked_screenshot.png');
  }

  #fixScreenshotPath(id, moment) {
    return join(this.root, id, `${moment}_screenshot.png`);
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
