import { useState, useEffect, type FormEvent } from 'react';
import { ArrowRight, ShieldCheck, LockKeyhole, Fingerprint, ChevronLeft } from 'lucide-react';
import type { Auth, Login, Endpoint } from './contract';

export function LoginWindow() {
  const [context, setContext] = useState<Login>();
  const [endpoint, setEndpoint] = useState<Endpoint>({ host: '', port: 22, user: 'root' });
  const [pin, setPin] = useState<{ fingerprint: string; known: boolean }>();
  const [agreed, setAgreed] = useState(false);
  const [method, setMethod] = useState<Auth['method']>('password');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  function choose(ep: Endpoint) {
    setEndpoint({ host: ep.host, port: ep.port, user: ep.user });
  }
  useEffect(() => {
    window.nomad.login().then(info => {
      setContext(info);
      const last = info.profiles.find(p => !info.target || info.target === p.host);
      if (last) choose(last);
      else if (info.target) choose({ host: info.target, port: 22, user: 'root' });
    }).catch(() => setError('Не удалось прочитать профили.'));
  }, []);
  const ready = pin && (pin.known || agreed);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setError(''); setBusy(true);
    try {
      if (!pin) {
        const res = await window.nomad.inspect(endpoint);
        if (!res.ok) setError(res.error);
        else setPin(res.value);
      } else if (ready) {
        const field = e.currentTarget.elements.namedItem('secret') as HTMLInputElement | null;
        const secret = field?.value ?? '';
        if (field) field.value = '';
        const res = await window.nomad.connect({ method, secret, fingerprint: pin.fingerprint });
        if (!res.ok) setError(res.error);
      }
    } catch { setError('Не удалось установить соединение.'); }
    finally { setBusy(false); }
  }
  return <main className="login">
    <div className="eyebrow"><LockKeyhole/> Подключение по SSH</div>
    <h1>{context?.role === 'vpn' ? 'Показатели VPN-сервера' : 'Подключить диспетчер'}</h1>
    <p>{pin ? endpoint.user + '@' + endpoint.host + ' · порт ' + endpoint.port
      : context?.target ? 'Для чтения CPU, памяти и диска нужен прямой доступ к текущему VPS.'
      : 'Для уже установленного диспетчера. Нужен доступ к Docker на VPS.'}</p>
    <form onSubmit={submit} autoComplete="off">
      <fieldset disabled={busy}>
        {!pin && <>
          {!!context?.profiles.length && !context.target && <label>Недавние подключения
            <select value="" onChange={e => choose(context.profiles[Number(e.target.value)])}>
              <option value="" disabled>Выбрать адрес</option>
              {context.profiles.map((p,i) => <option value={i} key={i}>{p.user}@{p.host} · {p.port}</option>)}
            </select>
          </label>}
          <div className="fields"><label>IPv4 сервера
            <input required autoFocus={!context?.target} readOnly={!!context?.target} placeholder="192.0.2.18"
              value={endpoint.host} onChange={e => setEndpoint({ ...endpoint, host: e.target.value.trim() })}/>
          </label><label>Порт<input required type="number" min={1} max={65535} value={endpoint.port || ''}
            onChange={e => setEndpoint({ ...endpoint, port: Number(e.target.value) })}/></label></div>
          <label>Пользователь SSH<input required value={endpoint.user} autoCapitalize="off"
            onChange={e => setEndpoint({ ...endpoint, user: e.target.value.trim() })}/></label>
          <div className="note"><ShieldCheck/>Сначала проверим ключ сервера. Для входа можно использовать пароль, файл ключа или SSH-агент.</div>
        </>}
        {pin && <>
          <div className="pin"><b><Fingerprint/>{pin.known ? 'Сохранённый ключ совпадает' : 'Сверьте отпечаток SSH'}</b>
            <code>{pin.fingerprint}</code>
            {!pin.known && <small>Откройте консоль в кабинете хостера. Для проверки выполните
              <code>for k in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$k" -E sha256; done</code></small>}
          </div>
          {!pin.known && <label className="agree"><input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)}/>Отпечаток совпадает с одним из ключей в консоли VPS</label>}
          {ready && <>
            <label>Способ входа<select value={method} onChange={e => setMethod(e.target.value as Auth['method'])}>
              <option value="password">Пароль</option><option value="key">Файл ключа SSH</option><option value="agent">SSH-агент</option>
            </select></label>
            {method !== 'agent' && <label>{method === 'key' ? 'Пароль ключа, если задан' : 'Пароль пользователя'}
              <input key={method} name="secret" type="password" maxLength={4096} required={method === 'password'} autoComplete="off"/>
            </label>}
            <small>Сохраняются только адрес, порт, пользователь, роль VPS и отпечаток.</small>
          </>}
        </>}
        {error && <div role="alert" className="warning">{error}</div>}
        <div className="actions">{pin && <button type="button" onClick={() => {setPin(undefined); setAgreed(false); setError('');}}><ChevronLeft/>Назад</button>}
          <button type="submit" className="primary" disabled={!context || (!!pin && !ready)}>
            {busy ? 'Проверяем…' : !pin ? 'Проверить сервер' : method === 'key' ? 'Выбрать ключ и войти' : 'Подключиться'} <ArrowRight/>
          </button>
        </div>
      </fieldset>
    </form>
  </main>;
}
