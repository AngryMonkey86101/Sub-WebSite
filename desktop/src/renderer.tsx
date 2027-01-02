import { useState, useEffect, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ArrowLeftRight, Box, CalendarDays, CheckCircle2, ChevronRight, CircleAlert,
  CircleHelp, Clock3, Cpu, Database, Eye, Globe2, History, Info, LayoutGrid, ListChecks, LockKeyhole,
  LogOut, Plus, RefreshCw, Server, ShieldCheck, Wallet, X } from 'lucide-react';
import type { Reading, Role, Snapshot, Metrics } from './contract';
import { demo, samples } from './demo';
import { duration, health, phaseNames, stage, stamp, time } from './format';
import { LoginWindow } from './login';
import './style.css';

const pages = [
  ['Обзор', 'Обзор серверов', LayoutGrid], ['Расписание', 'Плановая смена', CalendarDays],
  ['Переезды', 'Журналы переездов', ArrowLeftRight], ['Заказы VPS', 'Заказы и удаление', ListChecks],
  ['Бэкапы', 'Резервная копия', Database], ['О приложении', 'О приложении', CircleHelp]
] as const;
const provider = (s?: string | null) => s === 'zomro' ? 'Zomro' : s === 'aeza' ? 'Aeza' : '—';
const money = (s: Snapshot) => s.balance.amount == null ? '—' :
  s.balance.amount.toLocaleString('ru-RU', { maximumFractionDigits:4 }) + ' ' + (s.balance.currency ?? '');
const sizes = (n: number) => (n/1048576).toLocaleString('ru-RU',{maximumFractionDigits:2});
const byteSize = (n: number | null) => n ? (n/1024).toLocaleString('ru-RU',{maximumFractionDigits:1}) + ' КБ' : '—';
type Point = Pick<Metrics, 'at'|'cpu'>;
type Hosts = { dispatcher: Reading; vpn?: Reading };
type Problems = Partial<Record<Role, string>>;
function row(title: string, value: ReactNode) {
  return <div className="pair"><span>{title}</span><b>{value}</b></div>;
}
function Note({ children, bad=false }: {children: ReactNode; bad?: boolean}) {
  return <div className={bad ? 'note warning':'note'} role={bad?'alert':'status'}>{bad?<CircleAlert/>:<Info/>}<div>{children}</div></div>;
}
function Graph({ points, role }: { points: Point[]; role: Role }) {
  const valid = points.filter(p => p.cpu !== null);
  const ceiling = Math.max(25, Math.ceil(Math.max(...valid.map(p => p.cpu!))/25)*25);
  const last = points.at(-1)!;
  const start = points[0].at;
  const y = (v:number) => 92 - 88*v/ceiling;
  const x = (p:Point) => 400*(p.at-start)/Math.max(1,last.at-start);
  const runs: Point[][] = [];
  for (const p of points) {
    if (p.cpu === null) { runs.push([]); continue; }
    const prev = runs.at(-1)?.at(-1);
    if (!prev || p.at - prev.at > 70000) runs.push([p]); else runs.at(-1)!.push(p);
  }
  return <div className="chart">
    <div className="split"><span className="muted"><Cpu/> Процессор</span><strong>{last.cpu == null ? '—' : last.cpu+'%'}</strong></div>
    <svg viewBox="0 0 400 98" preserveAspectRatio="none" role="img" aria-label={'CPU за время сеанса, шкала до '+ceiling+'%'}>
      <defs><linearGradient id={role} x1="0" y1="0" x2="0" y2="1"><stop stopColor="currentColor" stopOpacity=".23"/><stop offset="1" stopColor="currentColor" stopOpacity=".02"/></linearGradient></defs>
      <path d="M0 5H400M0 49H400M0 92H400" stroke="#dbe4ed" strokeDasharray="4 5"/>
      {runs.map((run,i) => {
        if (!run.length) return null;
        const line = run.map((p,j) => (j?'L':'M') + x(p)+' '+y(p.cpu!)).join(' ');
        const end = run.at(-1)!;
        return <g key={i}>
          <path d={line+' L'+x(end)+' 92 L'+x(run[0])+' 92Z'} fill={'url(#'+role+')'}/>
          <path d={line} fill="none" stroke="currentColor" strokeWidth="2.2" vectorEffect="non-scaling-stroke"/>
          <circle cx={x(end)} cy={y(end.cpu!)} r="3" fill="currentColor"/>
        </g>;
      })}
    </svg>
    <div className="split"><small>{valid.length < 2 ? 'Собираем замеры…' : time(start)}</small><small>{time(last.at)} МСК</small></div>
  </div>;
}
function meter(label: string, used: number, total: number) {
  return <div className="meter"><div className="split"><small>{label}</small><b>{sizes(used)} / {sizes(total)} ГБ</b></div>
    <progress max={total} value={used} aria-label={label}/></div>;
}
function HostCard({ data, role, points, address, error, connect, busy }: {
  data?: Reading; role: Role; points: Point[]; address: string | null; error?: string; connect: () => void; busy: boolean;
}) {
  const vpn = role === 'vpn', m = data?.metrics;
  return <section className={'panel host '+role}>
    <div className="split"><div className="inline">
      <div className="iconbox">{vpn ? <ShieldCheck/> : <Server/>}</div>
      <div><h2>{vpn ? 'VPN-сервер' : 'Диспетчер'}</h2><small>{address ?? 'IP не определён'}</small></div>
    </div><span className={'badge '+(error||!m?'neutral':'')}>{error?'Нет связи':m?'В сети':'Без SSH'}</span></div>
    {m && points.length ? <>
      <Graph role={role} points={points}/>
      <div className="grid meters">{meter('Память',m.ram-m.available,m.ram)}{meter('Диск /',m.used,m.disk)}</div>
      <div className="split foot"><small><Clock3/> В работе · {duration(m.uptime)}</small>
        {error?<button className="link" disabled={busy} onClick={connect}>Подключиться</button>:<small>Опрос каждые 30 с</small>}</div>
    </>:<div className="empty">
      <Activity/><h3>Показатели сервера</h3><p>Загрузка CPU, память, диск и время работы доступны по SSH к этому VPS.</p>
      <button disabled={!address||busy} onClick={connect}><Plus/>Подключить VPN-сервер</button>
    </div>}
  </section>;
}
function Summary({s, now, stale}: {s:Snapshot; now:number; stale:boolean}) {
  const portal = health(s,now,stale), status = stage(s.migration.phase);
  const b = s.backup;
  return <section className="panel summary">
    <div><span><Globe2/>Портал из РФ</span><strong className={portal==='Доступен'?'ok':'bad'}>{portal}</strong><small>{stamp(s.monitor.offline??s.monitor.checkedAt)}</small></div>
    <div><span><ArrowLeftRight/>Переезд</span><strong className={s.migration.phase==='failed'?'bad':''}>{status}</strong><small>{stamp(s.migration.at)}</small></div>
    <div><span><Database/>Бэкап</span><strong className={b.failed?'bad':''}>{b.at?time(b.at):'—'}</strong>
      <small>{b.failed?'Ошибка получения':b.at?stamp(b.at)+' · '+byteSize(b.size):'Пока нет копий'}</small></div>
    <div><span><Wallet/>Баланс Zomro</span><strong className={s.balance.low||s.balance.failed?'bad':''}>{money(s)}</strong><small>{s.balance.failed?'Ошибка обновления':stamp(s.balance.at)}</small></div>
  </section>;
}
function Calendar({s,more}: {s:Snapshot;more?:()=>void}) {
  const p = s.schedule;
  return <section className="panel"><div className="split"><h2>Плановая смена</h2>
    {more && <button className="link" onClick={more}>Подробнее <ChevronRight/></button>}</div>
    <p>{!p.enabled?'Выключена':p.hours?'Каждые '+p.hours+' ч · заказ за '+p.overlap+' ч':'Каждые '+p.days+' дн. в '+p.time+' МСК'}</p>
    {row('Заказ VPS',p.enabled?stamp(p.order):'Выключен')}
    {row('Переключение',p.enabled?stamp(p.next):'Выключено')}
    {row('Предел оплаты VPS',stamp(p.paid))}
    {!more && <>
      {row('Последняя смена',stamp(p.last))}
      {row('Запас на подготовку',p.overlap+' ч')}
      {row('Предварительная подготовка',stage(s.migration.planned))}
      {row('Аварийный переезд',p.emergency?'Через '+p.after+' мин недоступности':'Выключен')}
      <p>Предел оплаты может быть расчётным. У Zomro учитывается срок первой оплаты и 24 часа от заказа.</p>
    </>}
  </section>;
}
function Details({s}: {s:Snapshot}) {
  const v = s.active;
  return <section className="panel"><h2>Действующий сервер</h2><p>{s.portal}</p>
    {row('Адрес по данным монитора',s.monitor.ip??'—')}
    {row('Адрес после смены',v.ip??'—')}{row('Хостер последнего VPS',provider(v.provider))}
    {row('ID последнего VPS',v.id??'—')}
    {row('Хостеры в настройках',s.schedule.providers.map(provider).join(' → ')||'—')}
    {row('Базовый тариф Zomro',s.tariff??'—')}{row('Дата-центр Zomro',s.dc??'—')}
    {row('Последний заказ',s.migration.order?s.migration.order+' из 2':'—')}
    {row('Тариф в переезде',s.migration.tariff??'—')}
  </section>;
}
const eventText = (title:string) => title.startsWith('Этап ') ? phaseNames[title.slice(5)]??title : title;
function Log({s,small,more}: {s: Snapshot; small?:boolean;more?:()=>void}) {
  const [id,setId] = useState('');
  const entry = s.history.find(v => v.id===id) ?? s.history[0];
  const events = small ? entry?.events.slice(-3).reverse() : entry?.events;
  return <section className="panel">
    <div className="split"><h2>{small?'Последние события':'Журнал этапов'}</h2>
      {small && <button className="link" onClick={more}>История <ChevronRight/></button>}</div>
    {entry ? <>
      {!small && <label>Переезд<select value={entry.id} onChange={e => setId(e.target.value)}>
        {s.history.map((v,i) => <option key={v.id} value={v.id}>{i+1}. {stamp(+v.id)} · {v.kind}</option>)}
      </select></label>}
      <p>{entry.kind} · {stamp(+entry.id)} МСК</p>
      {!small && <p>Показаны только распознанные события из последних 10 журналов. {entry.shortened?'Начало длинного журнала пропущено.':''}</p>}
      {events?.map(({at,title},i)=><div key={i} className="event"><History/>{eventText(title)}<small>{time(at)}</small></div>)}
      {!events?.length && <p>Пока нет распознанных событий.</p>}
    </>:<p>Переездов пока нет.</p>}
  </section>;
}
function Orders({s}:{s: Snapshot}) {
  const purposes = {old:'Предыдущий VPS',test:'Пробный',manual:'Очередь удаления',migration:'Переезд',pending:'Не подтверждён'};
  return <><SummaryOrders s={s}/>
    <section className="panel"><h2>Записи диспетчера · {s.count}</h2>
      <p>Здесь видны заказы на контроле у диспетчера. Полный каталог VPS остаётся в кабинете хостера.</p>
      {!s.count ? <div className="empty"><CheckCircle2/>Нет записей на контроле</div> :
        <table><thead><tr>{['Хостер','ID','Назначение','Состояние','Проверять с','Оплата до'].map(h=><th key={h}>{h}</th>)}</tr></thead>
          <tbody>{s.entries.map((e,i)=><tr key={i}><td>{provider(e.provider)}</td><td>{e.id??'—'}</td>
            <td>{e.purpose?purposes[e.purpose]:'—'}</td><td>{e.requested?'Запрошено удаление':e.building?'Сборка':'На контроле'}</td>
            <td>{stamp(e.until)}</td><td>{stamp(e.paid)}</td></tr>)}</tbody></table>}
      {s.count>s.entries.length && <small>Показаны первые {s.entries.length} записей.</small>}
    </section>
    <Note>Сервер в очереди может оставаться платным до подтверждения удаления у хостера.</Note></>;
}
function SummaryOrders({s}:{s:Snapshot}) {
  return <section className="panel">
    {row('Баланс Zomro',money(s))}{row('Проверен',stamp(s.balance.at))}
    {row('Базовый тариф и дата-центр',[s.tariff,s.dc].join(' / '))}
    {row('В очереди на удаление',s.entries.filter(e=>e.purpose==='manual').length)}
  </section>;
}
function Backup({s, now}: {s: Snapshot; now: number}) {
  const b=s.backup;
  return <><section className="panel"><h2>Последняя копия на диспетчере</h2>
    {row('Получена',stamp(b.at))}{row('Размер',byteSize(b.size))}{row('Интервал',b.interval/60000+' мин')}
    {row('Статус',b.failed?'Ошибка последней попытки':!b.at?'Нет данных':now-b.at>2*b.interval?'Копия устарела':'Получена')}
    </section><Note>Данные из состояния диспетчера. Архив и ключи расшифровки остаются на сервере. Пробное восстановление требуется проверять отдельно.</Note></>;
}
function About({version}:{version:string}) {
  return <section className="panel"><div className="inline"><div className="iconbox"><Box/></div>
    <div><h2>Nomad VPN Admin</h2><small>Версия {version} · предварительный выпуск</small></div></div>
    <p>Наблюдение за действующей связкой через SSH. Приложение не изменяет настройки и не запускает покупки или переезды.</p>
    <div className="pair"><span>Период обновления</span><b>30 секунд при открытом приложении</b></div>
    {row('График CPU','До 60 минут текущего сеанса')}{row('История переездов','До 10 журналов')}
    {row('Хранение на компьютере','Адреса, логины и отпечатки SSH')}
    <p>После смены IP для просмотра ресурсов VPN подключите новый VPS и сверьте его ключ через консоль хостера.</p>
  </section>;
}
function Dashboard() {
  const [version,setVersion] = useState('');
  const [page,setPage] = useState(0);
  const [live,setLive] = useState<Hosts|null>(null);
  const [busy,setBusy] = useState(false);
  const [errors,setErrors] = useState<Problems>({});
  const [notice,setNotice] = useState('');
  const [graphs,setGraphs] = useState<Record<Role,Point[]>>({ dispatcher: [], vpn: [] });
  const [now,setNow] = useState(Date.now);
  const lock=useRef(false);
  const hosts=live??demo, s=hosts.dispatcher.snapshot!, target=s.active.ip??s.monitor.ip;
  function navigate(i:number) { setPage(i); window.scrollTo(0,0); }
  async function run(fn:()=>Promise<void>) {
    if (lock.current) return;
    lock.current=true; setBusy(true); setNotice('');
    try { await fn(); } catch { setNotice('Ошибка сеанса. Подключитесь заново.'); }
    finally { lock.current=false; setBusy(false); }
  }
  function connect(role:Role) {
    void run(async()=>{
      const res=await window.nomad.open(role);
      if (!res.ok) return setNotice(res.error);
      const data=res.value;
      if (!data) return;
      if (role==='dispatcher') {
        setLive({dispatcher:data}); setGraphs({dispatcher:[data.metrics],vpn:[]}); setErrors({}); navigate(0);
      } else if (live) {
        setLive({...live,vpn:data}); setGraphs({...graphs,vpn:[data.metrics]}); setErrors({...errors,vpn:undefined});
      }
      setNow(Date.now());
    });
  }
  function close() {
    void run(async()=>{
      await window.nomad.disconnect();
      setErrors({}); setLive(null); setGraphs({ dispatcher:[],vpn:[] }); navigate(0);
    });
  }
  function refresh() {
    if (!live) return;
    void run(async()=>{
      const next = {...live}, issues:Problems={};
      const data = await window.nomad.read('dispatcher');
      if (!data.ok) {
        setErrors({ dispatcher:data.error, vpn:live.vpn?'Данные VPN не обновлены.':undefined });
        return;
      }
      next.dispatcher = data.value;
      const snap = data.value.snapshot!;
      if (next.vpn?.host !== (snap.active.ip??snap.monitor.ip)) delete next.vpn;
      if (next.vpn) {
        const second = await window.nomad.read('vpn');
        if (second.ok) next.vpn = second.value;
        else issues.vpn=second.error;
      }
      setErrors(issues); setLive(next);
      function add(points:Point[], reading?:Reading) {
        if (!reading) return [];
        const {at,cpu} = reading.metrics;
        return [...points.filter(p=>p.at<at && at-p.at<=3600000), {at,cpu}].slice(-180);
      }
      setGraphs(prev=>({dispatcher:add(prev.dispatcher,next.dispatcher),vpn:add(prev.vpn,next.vpn)}));
      setNow(Date.now());
    });
  }
  useEffect(()=>{ void window.nomad.version().then(setVersion); },[]);
  useEffect(()=>{
    if (!live) return;
    const poll=setInterval(refresh,30000);
    const watch=setInterval(()=>setNow(Date.now()),5000);
    return ()=>{clearInterval(poll);clearInterval(watch);};
  },[live]);
  const stale=!!live && (!!errors.dispatcher || now-hosts.dispatcher.metrics.at>90000);
  const observed=live?now:demo.dispatcher.metrics.at;
  return <div className="shell">
    <aside><div className="brand"><div className="logo"><Activity/></div> Nomad <em>VPN</em></div>
      <nav>{pages.map(([label,,Icon],i)=><div key={i}>
        {(i===0||i===3||i===5)&&<div className="caption">{i===0?'Мониторинг':i===3?'Ресурсы':'Приложение'}</div>}
        <button aria-current={page===i?'page':undefined} onClick={()=>navigate(i)}><Icon/>{label}</button>
      </div>)}</nav>
      <div className="sidefoot"><div><Eye/> Только просмотр</div>
        <button data-version title="О приложении" onClick={()=>navigate(5)}><Box/> Версия {version}</button>
      </div>
    </aside>
    <div className="workspace">
      <header><div className="split">
        <b className={live?'ok':'bad'}>{live?<LockKeyhole/>:<Info/>}{live?'SSH · '+hosts.dispatcher.host:'Демо · вымышленные данные'}</b>
        <div className="inline">
          {live && <><button disabled={busy} onClick={refresh} title="Обновить показатели"><RefreshCw/>Обновить</button>
            <button disabled={busy} onClick={close} title="Закрыть соединения"><LogOut/>Отключить</button></>}
          <button className="primary" disabled={busy} onClick={()=>connect('dispatcher')}><Plus/>{live?'Другой диспетчер':'Подключить диспетчер'}</button>
        </div>
      </div></header>
      <main>
        <div className="heading split"><div><h1>{pages[page][1]}</h1>
          <small>{s.portal} · Снимок в {time(hosts.dispatcher.metrics.at)} МСК</small></div>
          <span className={'badge '+(stale?'neutral':'')}><Eye/>{stale?'Снимок устарел':'Только чтение'}</span>
        </div>
        {notice && <Note bad>{notice}</Note>}
        {stale && <Note bad>{errors.dispatcher??'Снимок устарел. Проверьте часы на компьютере и диспетчере.'}
          <button className="link" disabled={busy} onClick={()=>connect('dispatcher')}>Повторить вход</button></Note>}
        {errors.vpn&&!errors.dispatcher&&<Note bad>{errors.vpn}</Note>}
        {s.migration.attention && <Note bad>Переключение требует проверки. Сверьте оба VPS и адреса DNS до дальнейших действий.</Note>}
        {s.active.ip && s.monitor.ip && s.active.ip!==s.monitor.ip && <Note bad>Адрес портала отличается от адреса последнего переезда. Проверьте DNS и расписание.</Note>}
        {page===0 && <>
          <Summary s={s} now={observed} stale={stale}/>
          <div className="grid">{(['dispatcher','vpn'] as const).map(role=>
            <HostCard key={role} role={role} data={hosts[role]} points={live?graphs[role]:samples(role==='vpn')}
              address={role==='vpn'?target:hosts.dispatcher.host} error={errors[role]||(stale?'Данные устарели':undefined)}
              busy={busy||(role==='vpn'&&stale)} connect={()=>connect(role)}/>)}</div>
          <div className="grid"><Calendar s={s} more={()=>navigate(1)}/><Log s={s} small more={()=>navigate(2)}/></div>
        </>}
        {page===1 && <div className="grid"><Calendar s={s}/><Details s={s}/></div>}
        {page===2 && <div className="grid"><Log s={s}/><Details s={s}/></div>}
        {page===3 && <Orders s={s}/>}
        {page===4 && <Backup s={s} now={observed}/>}
        {page===5 && <About version={version}/>}
      </main>
    </div>
  </div>;
}
createRoot(document.getElementById('root')!).render(location.hash==='#login'?<LoginWindow/>:<Dashboard/>);
