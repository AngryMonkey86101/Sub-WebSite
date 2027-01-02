import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const [major, minor, patch] = version.split('.').map(Number);
console.log('Номер версии сейчас ' + version);
console.log('Исправления → ' + [major, minor, patch + 1].join('.'));
console.log('Новые функции → ' + [major, minor + 1, 0].join('.'));
console.log('Номер остаётся прежним до согласования выпуска.');
