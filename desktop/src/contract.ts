import { z } from 'zod';

export const Role = z.enum(['dispatcher', 'vpn']);
export type Role = z.infer<typeof Role>;
export const Endpoint = z.strictObject({
  host: z.ipv4(), port: z.number().int().min(1).max(65535),
  user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/i)
});
export type Endpoint = z.infer<typeof Endpoint>;
export const Pin = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
export const Profile = Endpoint.extend({ fingerprint: Pin, role: Role });
export type Profile = z.infer<typeof Profile>;
export const Auth = z.strictObject({
  fingerprint: Pin, method: z.enum(['password', 'key', 'agent']),
  secret: z.string().max(4096)
});
export type Auth = z.infer<typeof Auth>;
export const Metrics = z.strictObject({
  at: z.number().positive(), cpu: z.number().min(0).max(100).nullable(),
  ram: z.number().positive(), available: z.number().nonnegative(),
  disk: z.number().positive(), used: z.number().nonnegative(), uptime: z.number().nonnegative()
});
export type Metrics = z.infer<typeof Metrics>;
const ts = z.number().min(0).max(8640000000000000).nullable();
const id = z.string().regex(/^\d{1,12}$/).nullable();
const ip = z.ipv4().nullable();
const provider = z.enum(['aeza', 'zomro']);
const phase = z.enum(['start', 'building', 'ssh', 'prepare', 'preparing', 'prepared', 'freeze',
  'finish', 'finishing', 'verify', 'done', 'failed', 'cancelled', 'needs-check']).nullable();
const kind = z.enum(['Ручной', 'Плановый', 'Аварийный', 'Переезд']);
export const Snapshot = z.strictObject({
  v: z.literal(1), portal: z.string().regex(/^[a-z0-9.-]{1,253}$/),
  monitor: z.strictObject({ status: z.enum(['up', 'down', 'unknown']).nullable(), checkedAt: ts, offline: ts, ip, interval: z.number().positive() }),
  active: z.strictObject({ provider: provider.nullable(), id, ip }),
  backup: z.strictObject({ at: ts, size: ts, failed: z.boolean(), interval: z.number().positive() }),
  balance: z.strictObject({ amount: z.number().nullable(), currency: z.enum(['EUR','USD','RUB','UAH']).nullable(), low: z.boolean(), at: ts, failed: z.boolean() }),
  schedule: z.strictObject({
    enabled: z.boolean(), hours: z.number(), days: z.number(), time: z.string().regex(/^\d\d:\d\d$/),
    overlap: z.number(), last: ts, next: ts, order: ts, paid: ts, emergency: z.boolean(),
    after: z.number(), providers: z.array(provider).max(2)
  }),
  migration: z.strictObject({ phase, at: ts, kind, order: z.number().nullable(), tariff: id, ip, attention: z.boolean(), planned: phase, plannedAt: ts }),
  tariff: id, dc: id, entries: z.array(z.strictObject({ provider: provider.nullable(), id,
    purpose: z.enum(['old','test','pending','migration','manual']).nullable(), until: ts, paid: ts, requested: ts, building: z.boolean()
  })).max(200), count: z.number().int().nonnegative(), queueCount: z.number().int().nonnegative(),
  history: z.array(z.strictObject({ id: z.string().regex(/^\d{13}$/), kind,
    events: z.array(z.strictObject({ at: z.number(), title: z.string().max(100) })).max(60), shortened: z.boolean()
  })).max(10)
});
export type Snapshot = z.infer<typeof Snapshot>;
export type Reading = { host: string; metrics: Metrics; snapshot?: Snapshot };
export type Login = { role: Role; profiles: Profile[]; target: string | null };
export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
export type Api = {
  version: () => Promise<string>;
  open: (role: Role) => Promise<Result<Reading | null>>;
  read: (role: Role) => Promise<Result<Reading>>;
  disconnect: () => Promise<void>;
  login: () => Promise<Login>;
  inspect: (ep: Endpoint) => Promise<Result<{ fingerprint: string; known: boolean }>>;
  connect: (auth: Auth) => Promise<Result<void>>;
};
declare global { interface Window { nomad: Api } }
