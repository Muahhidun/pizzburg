/**
 * Зоны доставки с особыми условиями (Дом, 02.01.2027).
 *
 * Город живёт по общим настройкам `Tenant.settings.delivery`. Зона —
 * исключение из них: список улиц со своей ценой для клиента, своей
 * ставкой курьеру и, если нужно, только с предоплатой. Первая такая —
 * район за железной дорогой: до него 7–8 км в одну сторону.
 *
 * Зона задаётся улицами, а не кругом или километрами, нарочно: границу
 * видно глазами, и курьеру не о чем спорить — улица либо в списке, либо
 * нет. Координаты не нужны: у части домов справочника их нет.
 *
 * Лежат в `Tenant.settings.deliveryZones`, меняются в админке.
 */
import { streetKey, streetTokens } from '../geo/address-search';

export interface DeliveryZone {
  id: string;
  name: string;
  streets: string[];
  /// Доставка для клиента, ₸: при любой сумме заказа, акции не действуют
  fee: number;
  /// Курьеру за поездку, ₸
  courierPay: number;
  /// Только Kaspi онлайн: ни наличных, ни карты курьеру
  prepayOnly: boolean;
  isActive: boolean;
}

/** Включённые зоны тенанта; записи с ошибками пропускаем */
export function deliveryZones(tenantSettings: unknown): DeliveryZone[] {
  const raw = (tenantSettings as { deliveryZones?: unknown } | null)?.deliveryZones;
  if (!Array.isArray(raw)) return [];
  const money = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  return raw.filter(
    (z): z is DeliveryZone =>
      !!z && z.isActive === true && typeof z.name === 'string' && Array.isArray(z.streets) &&
      money(z.fee) && money(z.courierPay),
  );
}

/// Что дописывают к улице в заказах старого приложения: «207 кв», «207 квартал 5»
const TAIL = /^(?:\d+[а-яa-z]?|кв|квл|кварт|д|дом)$/;

/** Улица адреса — из этого списка? Тип улицы («улица», «квартал») не важен */
export function streetInZone(street: string, zoneStreet: string): boolean {
  const key = streetKey(zoneStreet);
  if (!key) return false;
  if (streetKey(street) === key) return true;
  const own = streetTokens(zoneStreet);
  const words = streetTokens(street);
  return words.length > own.length && own.every((w, i) => words[i] === w) &&
    words.slice(own.length).every((w) => TAIL.test(w));
}

/** Зона адреса; null — обычный город */
export function zoneOf(tenantSettings: unknown, address: unknown): DeliveryZone | null {
  const street = (address as { street?: unknown } | null | undefined)?.street;
  if (typeof street !== 'string' || !street.trim()) return null;
  return deliveryZones(tenantSettings).find((z) => z.streets.some((s) => streetInZone(street, s))) ?? null;
}

export interface DeliveryPrice {
  minOrder: number;
  fee: number;
  /// Порог бесплатной доставки; null — бесплатной не бывает
  freeFrom: number | null;
  zone: DeliveryZone | null;
}

/** Цена доставки: одна формула для корзины, заказа и смены способа получения */
export function deliveryPrice(tenantSettings: unknown, subtotal: number, address?: unknown): DeliveryPrice {
  const s = (tenantSettings as { delivery?: { minOrder?: number; fee?: number; freeFrom?: number } } | null)?.delivery;
  const minOrder = s?.minOrder ?? 0;
  const zone = zoneOf(tenantSettings, address);
  if (zone) return { minOrder, fee: zone.fee, freeFrom: null, zone };
  const freeFrom = s?.freeFrom ?? null;
  return { minOrder, fee: freeFrom !== null && subtotal >= freeFrom ? 0 : (s?.fee ?? 0), freeFrom, zone: null };
}

const sum = (n: number) => `${Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} ₸`;

/** Оплата при получении в зоне с предоплатой или выключенный Kaspi */
export function zoneUnavailable(zone: DeliveryZone, kaspiOnline: boolean): string | null {
  return zone.prepayOnly && !kaspiOnline
    ? `Сюда («${zone.name}») доставляем только с оплатой Kaspi онлайн, а она сейчас недоступна. Можно забрать заказ самим.`
    : null;
}

/**
 * Условия зоны словами — отказ, если клиент их ещё не видел: приложения
 * до 1.0.6 показывают цену доставки до выбора адреса, и списать больше,
 * чем было на экране, молча нельзя.
 */
export function zoneTerms(zone: DeliveryZone, total: number): string {
  return (
    `Доставка по этому адресу («${zone.name}») — ${sum(zone.fee)} при любой сумме заказа` +
    `${zone.prepayOnly ? ', оплата только Kaspi онлайн' : ''}. К оплате ${sum(total)}. ` +
    `Если согласны, ${zone.prepayOnly ? 'выберите Kaspi и ' : ''}нажмите «Заказать» ещё раз.`
  );
}

/// Сколько помним, что клиент прочитал условия зоны
const TERMS_TTL_MS = 30 * 60_000;

/**
 * Кто уже видел условия зоны. В памяти: потеряется при перезапуске —
 * клиент прочитает их ещё раз, хуже не будет.
 */
export class ZoneTermsSeen {
  private readonly seen = new Map<string, number>();

  /** Видел — true; нет — запоминаем и false */
  check(key: string, now = Date.now()): boolean {
    for (const [k, at] of this.seen) if (now - at > TERMS_TTL_MS) this.seen.delete(k);
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    return false;
  }
}

export interface ZoneStatsRow {
  /// null — город
  zoneId: string | null;
  orders: number;
  /// Отменены или не вручены
  failed: number;
  avgTotal: number;
  streets: { street: string; orders: number }[];
}

/** Сколько заказов пришлось на город и на каждую зону */
export function zoneStats(
  zones: Pick<DeliveryZone, 'id' | 'streets'>[],
  orders: { street: string; total: number; failed: boolean }[],
): ZoneStatsRow[] {
  const rows = new Map<string | null, ZoneStatsRow & { sum: number }>();
  for (const id of [null, ...zones.map((z) => z.id)]) {
    rows.set(id, { zoneId: id, orders: 0, failed: 0, avgTotal: 0, streets: [], sum: 0 });
  }
  for (const o of orders) {
    let street: string | undefined;
    const zone = zones.find((z) => (street = z.streets.find((s) => streetInZone(o.street, s))) !== undefined);
    const row = rows.get(zone?.id ?? null)!;
    row.orders += 1;
    row.sum += o.total;
    if (o.failed) row.failed += 1;
    if (!street) continue;
    const s = row.streets.find((x) => x.street === street);
    if (s) s.orders += 1;
    else row.streets.push({ street, orders: 1 });
  }
  return [...rows.values()].map(({ sum: total, ...r }) => ({
    ...r,
    avgTotal: r.orders ? Math.round(total / r.orders) : 0,
    streets: r.streets.sort((a, b) => b.orders - a.orders),
  }));
}
