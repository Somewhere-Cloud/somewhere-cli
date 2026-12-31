import type { FSWatcher } from 'chokidar';
import { readdirSync } from 'node:fs';
import { join, sep } from 'node:path';

const LOOK_EVERY_MS = 1000;

/**
 * A new file is reported only by its folder's event, and macOS can deliver that
 * event many seconds late or never. Every second, hand the watcher whatever is
 * in the folders it watches that it does not know about; it then reports and
 * watches it like any other new file, and a late event reports nothing twice.
 */
export function reportUnseenFiles(watcher: FSWatcher, root: string, ignored: (path: string) => boolean): void {
  const look = setInterval(() => {
    if (watcher.closed) return clearInterval(look);
    for (const [folder, known] of Object.entries(watcher.getWatched())) {
      // The watcher also lists the folder above the root.
      if (folder !== root && !folder.startsWith(root + sep)) continue;
      const seen = new Set(known);
      for (const entry of entriesOf(folder)) {
        const path = join(folder, entry.name);
        if (seen.has(entry.name) || !(entry.isFile() || entry.isDirectory()) || ignored(path)) continue;
        // The third argument reports the path as new; without it, it is watched silently.
        watcher.add(path, undefined, true);
      }
    }
  }, LOOK_EVERY_MS);
}

function entriesOf(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    // Deleted, or unreadable: collecting the files for the next save reports that.
    return [];
  }
}
