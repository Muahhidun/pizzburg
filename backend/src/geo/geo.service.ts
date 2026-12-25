import { Injectable, Logger } from '@nestjs/common';
import { tidyAddress } from './missing-coords';
import { PrismaService } from '../prisma/prisma.service';
import {
  AddressEntry,
  findExact,
  findLoose,
  nearestHouses,
  searchAddresses,
  searchHouses,
  searchStreets,
} from './address-search';

/** Сколько найденных точек помним: с запасом на все адреса города */
const POINTS_LIMIT = 20_000;

export interface AddressSuggestion {
  /// Строка для показа в списке: «улица Абая, 38А»
  label: string;
  street: string;
  house: string;
  lat?: number;
  lng?: number;
}

/**
 * Подсказки адресов по собственному справочнику города.
 *
 * Свой справочник, а не внешний сервис: оформление заказа — самое дорогое
 * место в приложении, и оно не должно падать вместе с чужим API, кончившейся
 * квотой или истёкшим ключом. Заодно справочник работает зоной доставки.
 *
 * Весь Экибастуз — около 7 700 адресов, меньше мегабайта в памяти. Поэтому
 * справочник держится в процессе целиком, а не запрашивается из БД на каждую
 * букву: подсказка появляется мгновенно, а логика поиска (склонения,
 * казахские названия) может быть сколь угодно умной, не превращаясь в SQL.
 *
 * Данные — OpenStreetMap (ODbL), импорт `prisma/import-addresses.ts`.
 */
@Injectable()
export class GeoService {
  private readonly logger = new Logger(GeoService.name);

  private cache: AddressEntry[] | null = null;
  private cacheTenant: string | null = null;
  private loading: Promise<AddressEntry[]> | null = null;
  /**
   * Найденные точки: одни и те же дома спрашивают доска, связки, рейтинг и
   * список адресов. Привязаны к загруженному справочнику — правка адреса
   * загружает новый, и старые ответы уходят вместе с прежним.
   */
  private points = new WeakMap<AddressEntry[], Map<string, { lat: number; lng: number } | null>>();

  constructor(private readonly prisma: PrismaService) {}

  /** Сбрасывается после импорта и правок в админке */
  invalidate() {
    this.cache = null;
    this.cacheTenant = null;
  }

  private async book(tenantSlug = 'pizzburg'): Promise<AddressEntry[]> {
    if (this.cache && this.cacheTenant === tenantSlug) return this.cache;
    // Параллельные запросы на старте не должны читать таблицу по разу
    // каждый: первый читает, остальные ждут его.
    if (this.loading) return this.loading;

    this.loading = (async () => {
      const tenant = await this.prisma.tenant.findUnique({
        where: { slug: tenantSlug },
        select: { id: true },
      });
      if (!tenant) return [];
      const rows = await this.prisma.address.findMany({
        where: { tenantId: tenant.id, isDeliverable: true },
        select: { street: true, house: true, lat: true, lng: true },
      });
      this.cache = rows;
      this.cacheTenant = tenantSlug;
      this.logger.log(`Справочник адресов загружен: ${rows.length}`);
      return rows;
    })().finally(() => {
      this.loading = null;
    });

    return this.loading;
  }

  /** Справочник заполнен — иначе приложение оставит ручной ввод */
  async configured(): Promise<boolean> {
    return (await this.book()).length > 0;
  }

  /**
   * Подсказки по одной строке.
   *
   * Пока номер дома не введён, отдаём улицы: на улице Беркимбаева 217
   * домов, и показать из них первые восемь — значит показать ничего.
   * Как только в запросе появилась цифра, отдаём готовые адреса.
   */
  async suggest(query: string): Promise<AddressSuggestion[]> {
    const q = query.trim();
    // Меньше трёх символов — это ещё не запрос, а шум
    if (q.length < 3) return [];
    const entries = await this.book();

    const addresses = searchAddresses(entries, q);
    if (addresses.length > 0) return addresses.map((a) => this.toSuggestion(a));

    return searchStreets(entries, q).map((street) => ({
      label: street,
      street,
      house: '',
    }));
  }

  /** Дома выбранной улицы — второй шаг после выбора улицы */
  async houses(street: string, query = ''): Promise<AddressSuggestion[]> {
    if (!street.trim()) return [];
    const entries = await this.book();
    return searchHouses(entries, street, query).map((a) =>
      this.toSuggestion(a),
    );
  }

  /**
   * Координаты дома. В заказе хранится только улица и дом, а курьеру нужен
   * маршрут в 2ГИС в одно касание — берём точку из справочника.
   */
  /** Дом справочника по адресу «как попало» — с точкой или без */
  async entryOf(tenantSlug: string, street: string, house: string): Promise<AddressEntry | null> {
    if (!street.trim() || !house.trim()) return null;
    return findLoose(await this.book(tenantSlug), street, house);
  }

  async coordsOf(
    tenantSlug: string,
    street: string,
    house: string,
  ): Promise<{ lat: number; lng: number } | null> {
    if (!street.trim() || !house.trim()) return null;
    // «Ауэзова 47б» из чека Poster или адреса заведения — тоже находим
    const book = await this.book(tenantSlug);
    let known = this.points.get(book);
    if (!known) this.points.set(book, (known = new Map()));
    const key = `${street}\n${house}`;
    const hit = known.get(key);
    if (hit !== undefined) return hit;
    // Новый адрес — это доли миллисекунды или несколько, но их бывает
    // тысяча подряд (рейтинг за 4 недели): между ними пропускаем заказы,
    // кассу и курьеров, иначе сервер на это время замирает (25.12.2026)
    await new Promise((r) => setImmediate(r));
    const point = this.lookup(book, street, house);
    if (known.size >= POINTS_LIMIT) known.clear();
    known.set(key, point);
    return point;
  }

  private lookup(book: AddressEntry[], street: string, house: string): { lat: number; lng: number } | null {
    let found = findLoose(book, street, house);
    // «улица Мухтара Ауэзова 32/3» + «32/3» — номер дома вписан в улицу
    if (!found) {
      const t = tidyAddress(street, house);
      if (t.street !== street.trim() || t.house !== house.trim()) found = findLoose(book, t.street, t.house);
    }
    return typeof found?.lat === 'number' && typeof found?.lng === 'number'
      ? { lat: found.lat, lng: found.lng }
      : null;
  }

  /**
   * Дома рядом с геолокацией клиента — «Определить автоматически».
   * Пустой список — значит рядом нет домов справочника (за городом, в
   * помещении, где GPS промахнулся): приложение оставит ручной ввод.
   */
  async nearest(lat: number, lng: number) {
    return nearestHouses(await this.book(), lat, lng).map((e) => ({
      ...this.toSuggestion(e),
      meters: e.meters,
    }));
  }

  /** Есть ли такой адрес в справочнике */
  async verify(street: string, house: string) {
    const found = findExact(await this.book(), street, house);
    return found
      ? { known: true, street: found.street, house: found.house }
      : { known: false };
  }

  /**
   * «Моего адреса нет в списке».
   *
   * Закрытый справочник рано или поздно не найдёт реальный адрес реального
   * человека: новый дом, переименованная улица. Заявку сохраняем и заказ
   * пропускаем — иначе мы просто теряем клиента и узнаём об этом только по
   * выручке.
   */
  async requestAddress(
    tenantSlug: string,
    raw: string,
    customerId?: string,
    phone?: string,
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true },
    });
    if (!tenant) return { ok: false };
    await this.prisma.addressRequest.create({
      data: {
        tenantId: tenant.id,
        raw: raw.trim().slice(0, 300),
        customerId: customerId ?? null,
        phone: phone ?? null,
      },
    });
    return { ok: true };
  }

  private toSuggestion(entry: AddressEntry): AddressSuggestion {
    return {
      label: `${entry.street}, ${entry.house}`,
      street: entry.street,
      house: entry.house,
      lat: entry.lat ?? undefined,
      lng: entry.lng ?? undefined,
    };
  }
}
