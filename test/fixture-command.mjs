import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// The fixture polls the command file. On Windows, opening it for writing
// while the reader holds it can fail. Retry only the write, with the same id.
export async function writeFixtureCommand(file, body) {
  const json = JSON.stringify(body);
  for (let attempt = 1; ; attempt++) {
    try {
      await writeFile(file, json);
      return;
    } catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= 20) throw error;
      await delay(25);
    }
  }
}
