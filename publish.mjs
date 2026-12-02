import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const msg = process.argv.slice(2).join(' ').trim() || `Update Mushoku JP Reader (${new Date().toISOString().slice(0, 10)})`;

const run = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });

run(process.execPath, ['scripts/verify.mjs']);
run('git', ['add', '-A']);
try {
  run('git', ['commit', '-m', msg]);
} catch {
  console.log('Нет новых изменений для коммита.');
}
run('git', ['push', '-u', 'origin', 'main']);
console.log('✓ Опубликовано в GitHub Pages! Сайт обновится через ~20–40 секунд.');
