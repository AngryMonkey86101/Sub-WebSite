import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Profile, type Endpoint } from './contract';
import { UserError } from './ssh';

export function checkPin(profiles: Profile[], ep: Endpoint, current: string) {
  const saved = profiles.find(p => p.host === ep.host && p.port === ep.port);
  if (saved && saved.fingerprint !== current) {
    throw new UserError('Ключ хоста изменился. Вход заблокирован.\nБыл ' + saved.fingerprint +
      '\nСейчас ' + current + '\nПроверьте адрес и отпечаток в консоли хостера.');
  }
  return !!saved;
}
export function profiles(file: string) {
  try {
    return Profile.array().parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new UserError('Не удалось проверить сохранённые отпечатки. Проверьте profiles.json.');
  }
}
export function remember(file: string, value: Profile) {
  const checked = Profile.parse(value);
  const old = profiles(file);
  checkPin(old, checked, checked.fingerprint);
  const list = old.filter(p => p.host !== checked.host || p.port !== checked.port || p.role !== checked.role);
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify([checked, ...list], null, 2), { mode: 0o600 });
  renameSync(temp, file);
}
