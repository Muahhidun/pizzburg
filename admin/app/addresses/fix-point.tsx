'use client';

import 'leaflet/dist/leaflet.css';
import { useEffect, useRef, useState } from 'react';
import type { CircleMarker, Map as LeafletMap } from 'leaflet';
import { AddressesResponse, api } from '@/lib/api';

/**
 * Точка дома с телефона (Дом, 19.12.2026): из Telegram «у адреса нет точки»
 * ведёт сюда с улицей и домом. Карта открывается на этой улице (по соседним
 * домам справочника) или на подсказке из отметок курьеров — остаётся
 * нажать на дом и «Сохранить». Раньше нужно было искать дом в длинном
 * списке и вставлять координаты руками.
 */
const CITY = { lat: 51.7236, lng: 75.3227 };

const norm = (v: string) => v.toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ').trim();

export function FixPoint({
  street,
  house,
  order,
  next,
  onSaved,
  onClose,
}: {
  street: string;
  house: string;
  order?: string;
  /** Следующий дом без точки — пройти список подряд */
  next?: { label: string; go: () => void } | null;
  onSaved?: () => void;
  onClose?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<LeafletMap | null>(null);
  const marker = useRef<CircleMarker | null>(null);
  const [point, setPoint] = useState<{ lat: number; lng: number } | null>(null);
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let dead = false;
    setPoint(null);
    setSaved(false);
    setError('');
    setHint('');
    (async () => {
      const L = (await import('leaflet')).default;
      // Подсказка одного дома, а не весь список «без координат»: тот
      // считается долго и держит сервер
      const [dir, hintRes] = await Promise.all([
        api.get<AddressesResponse>(`/admin/addresses?q=${encodeURIComponent(street)}&page=1`).catch(() => null),
        api
          .get<{ suggestion: { lat: number; lng: number; used: number; total: number } | null }>(
            `/admin/addresses/point-hint?street=${encodeURIComponent(street)}&house=${encodeURIComponent(house)}`,
          )
          .catch(() => null),
      ]);
      if (dead || !box.current) return;
      const sameStreet = (dir?.items ?? []).filter(
        (a) => norm(a.street) === norm(street) && typeof a.lat === 'number' && typeof a.lng === 'number',
      );
      const exact = sameStreet.find((a) => norm(a.house) === norm(house));
      const suggestion = hintRes?.suggestion;
      let center = CITY;
      let zoom = 13;
      let start: { lat: number; lng: number } | null = null;
      if (exact) {
        start = { lat: exact.lat!, lng: exact.lng! };
        center = start;
        zoom = 18;
        setHint('У этого дома точка уже есть — можно поправить.');
      } else if (suggestion) {
        start = { lat: suggestion.lat, lng: suggestion.lng };
        center = start;
        zoom = 18;
        setHint(`Синяя точка — где курьеры нажимали «Доставлен» (${suggestion.used} из ${suggestion.total}). Проверьте дом.`);
      } else if (sameStreet.length > 0) {
        center = {
          lat: sameStreet.reduce((s, a) => s + a.lat!, 0) / sameStreet.length,
          lng: sameStreet.reduce((s, a) => s + a.lng!, 0) / sameStreet.length,
        };
        zoom = 16;
        setHint('Карта открыта на этой улице. Найдите дом и нажмите на него.');
      } else {
        setHint('Улицы нет в справочнике — найдите дом на карте и нажмите на него.');
      }
      const m = L.map(box.current, { zoomControl: true }).setView([center.lat, center.lng], zoom);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© OpenStreetMap',
      }).addTo(m);
      // Соседние дома улицы — серые точки с номерами: по ним видно, где нужный
      for (const a of sameStreet.slice(0, 300)) {
        L.circleMarker([a.lat!, a.lng!], { radius: 4, color: '#737373', weight: 1, fillOpacity: 0.6 })
          .bindTooltip(a.house, { permanent: zoom >= 17, direction: 'top', className: 'text-[10px]' })
          .addTo(m);
      }
      const place = (p: { lat: number; lng: number }) => {
        setPoint(p);
        setSaved(false);
        if (marker.current) marker.current.setLatLng([p.lat, p.lng]);
        else
          marker.current = L.circleMarker([p.lat, p.lng], { radius: 10, color: '#2563eb', weight: 3, fillOpacity: 0.4 }).addTo(m);
      };
      if (start) place(start);
      m.on('click', (e) => place({ lat: e.latlng.lat, lng: e.latlng.lng }));
      map.current = m;
    })().catch((e) => setError(e instanceof Error ? e.message : String(e)));
    return () => {
      dead = true;
      map.current?.remove();
      map.current = null;
      marker.current = null;
    };
  }, [street, house]);

  async function save() {
    if (!point) return;
    setBusy(true);
    setError('');
    try {
      await api.post('/admin/addresses/point', {
        street,
        house,
        point: `${point.lat.toFixed(6)}, ${point.lng.toFixed(6)}`,
      });
      setSaved(true);
      onSaved?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const search2gis = `https://2gis.kz/search/${encodeURIComponent(`Экибастуз ${street} ${house}`)}`;

  return (
    <section className="mt-4 rounded-2xl border-2 border-blue-500 p-4">
      <h2 className="text-lg font-semibold">
        📍 Точка дома: {street}, {house}
        {order && <span className="font-normal text-neutral-500"> · заказ №{order}</span>}
      </h2>
      <p className="mt-1 text-sm text-neutral-500">{hint || 'Загружаем карту…'}</p>
      {/* relative z-0: слои карты не поверх выезжающего меню (19.12.2026) */}
      <div ref={box} className="relative z-0 mt-3 h-[60vh] min-h-72 w-full overflow-hidden rounded-xl" />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          onClick={save}
          disabled={!point || busy || saved}
          className="rounded-xl bg-blue-600 px-5 py-2.5 font-semibold text-white disabled:opacity-40"
        >
          {saved ? '✅ Точка сохранена' : busy ? 'Сохраняем…' : 'Сохранить точку'}
        </button>
        {next && (
          <button
            onClick={next.go}
            className={`rounded-xl px-4 py-2.5 font-semibold ${
              saved ? 'bg-black text-white dark:bg-white dark:text-black' : 'border border-black/15 dark:border-white/20'
            }`}
          >
            {saved ? 'Дальше' : 'Пропустить'}: {next.label} →
          </button>
        )}
        <a href={search2gis} target="_blank" rel="noreferrer" className="text-sm text-blue-600 underline">
          Проверить дом в 2ГИС
        </a>
        {onClose && (
          <button onClick={onClose} className="ml-auto text-sm text-neutral-500 underline">
            Закрыть карту
          </button>
        )}
      </div>
      {!point && <p className="mt-2 text-sm text-neutral-500">Нажмите на дом на карте — появится синяя точка.</p>}
      {saved && <p className="mt-2 text-sm text-green-700 dark:text-green-400">Готово: дальше по этому дому «Доставлен» и связки проверяются по точке.</p>}
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </section>
  );
}
