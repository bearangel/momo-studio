import fs from 'node:fs';
import path from 'node:path';

/** 逐段跟随符号链接，包括悬空链接；无法安全解析时抛错，不静默降级。 */
export function canonicalPath(input: string): string {
  const absolute = path.isAbsolute(input) ? input : `${process.cwd()}${path.sep}${input}`;
  const root = path.parse(absolute).root;
  const segments = (p: string) => p.split(path.sep).filter((part) => part !== '' && part !== '.');
  const queue = segments(absolute.slice(root.length));
  let current = root;
  let hops = 0;
  while (queue.length) {
    const part = queue.shift();
    if (part === undefined) break;
    if (part === '..') { current = path.dirname(current); continue; }
    const next = path.join(current, part);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(next); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') { current = next; continue; }
      throw err;
    }
    if (!stat.isSymbolicLink()) { current = next; continue; }
    if (++hops > 40) throw new Error('符号链接层数超过上限');
    const target = fs.readlinkSync(next);
    if (!target) throw new Error('符号链接目标为空');
    if (path.isAbsolute(target)) current = path.parse(target).root;
    queue.unshift(...segments(path.isAbsolute(target) ? target.slice(path.parse(target).root.length) : target));
  }
  return current;
}
