'use client';

import 'leaflet/dist/leaflet.css';
import { useEffect, useRef, useState } from 'react';
import type { Map as LeafletMap } from 'leaflet';
import { api } from '@/lib/api';

/**
 * Маршрут поездки на карте (Дом, 29.12.2026): из сообщения «🧭» в группе.
 * Синяя линия — к клиенту, оранжевая — обратно; стоянки — с минутами.
 */
type Stop = { lat: number; lng: number; from: string; minutes: number };
type Leg = { km: number; straightKm: number; roadKm?: number | null; minutes: number; stops: Stop[] };
type Trip = {
  courier: string | null;
  pickedUpAt: string | null;
  venue: { lat: number; lng: number } | null;
  drops: { number: string; address: string; deliveredAt: string | null; lat: number | null; lng: number | null }[];
  lines: string[];
  out: Leg | null;
  back: (Leg & { returned: boolean; from: string; to: string }) | null;
  noRoute: string | null;
  points: { at: string; lat: number; lng: number; back: boolean }[];
};

const OUT = '#2563eb';
const BACK = '#ea580c';
const clock = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Almaty' }) : '—';
const km = (v: number) => v.toFixed(1).replace('.', ',');
const norm = (l: Leg) => (l.roadKm == null ? `по прямой ${km(l.straightKm)}` : `обычно ${km(l.roadKm)}`);
const esc = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export default function TripPage() {
  const box = useRef<HTMLDivElement>(null);
  const [trip, setTrip] = useState<Trip | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const task = new URLSearchParams(window.location.search).get('task');
    if (!task) return setError('В ссылке нет заказа');
    api
      .get<Trip>(`/admin/couriers/trips/${encodeURIComponent(task)}`)
      .then(setTrip)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  useEffect(() => {
    if (!trip || !box.current) return;
    let map: LeafletMap | null = null;
    let dead = false;
    (async () => {
      const L = (await import('leaflet')).default;
      if (dead || !box.current) return;
      const m = L.map(box.current).setView([51.7236, 75.3227], 13);
      map = m;
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(m);
      const all: [number, number][] = [];
      const ll = (p: { lat: number; lng: number }): [number, number] => [p.lat, p.lng];
      const outPts = trip.points.filter((p) => !p.back);
      const backPts = trip.points.filter((p) => p.back);
      // Обратный путь начинается там, где кончился путь к клиенту
      if (outPts.length && backPts.length) backPts.unshift(outPts[outPts.length - 1]);
      for (const [pts, color] of [[outPts, OUT], [backPts, BACK]] as const) {
        if (pts.length < 2) continue;
        L.polyline(pts.map(ll), { color, weight: 5, opacity: 0.75 }).addTo(m);
        // Время вдоль пути: нажать на точку. Не чаще раза в минуту
        let last = 0;
        for (const p of pts) {
          const t = new Date(p.at).getTime();
          if (t - last < 60_000) continue;
          last = t;
          L.circleMarker(ll(p), { radius: 4, color, weight: 1, fillOpacity: 0.9 }).bindTooltip(clock(p.at)).addTo(m);
        }
        all.push(...pts.map(ll));
      }
      const pin = (p: { lat: number; lng: number }, color: string, text: string) => {
        L.circleMarker(ll(p), { radius: 11, color, weight: 4, fillColor: '#fff', fillOpacity: 1 })
          .bindTooltip(text, { permanent: true, direction: 'top', offset: [0, -10] })
          .addTo(m);
        all.push(ll(p));
      };
      if (trip.venue) pin(trip.venue, '#171717', 'ТРЦ');
      trip.drops.forEach((d, i) => {
        if (d.lat == null || d.lng == null) return;
        const seq = trip.drops.length > 1 ? `${i + 1}. ` : '';
        pin({ lat: d.lat, lng: d.lng }, '#16a34a', `${seq}№${esc(d.number)} · ${clock(d.deliveredAt)}`);
      });
      for (const s of [...(trip.out?.stops ?? []), ...(trip.back?.stops ?? [])]) {
        pin(s, '#dc2626', `стоял ${Math.round(s.minutes)} мин с ${clock(s.from)}`);
      }
      if (all.length) m.fitBounds(L.latLngBounds(all), { padding: [40, 40], maxZoom: 17 });
    })().catch((e) => setError(e instanceof Error ? e.message : String(e)));
    return () => {
      dead = true;
      map?.remove();
    };
  }, [trip]);

  return (
    <div className="space-y-3">
      <a href="/couriers?tab=trips" className="text-sm text-blue-600 underline">
        ← Все маршруты
      </a>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {!trip && !error && <p className="text-sm text-neutral-500">Загружаем…</p>}
      {trip && (
        <>
          <div>
            <h1 className="text-2xl font-bold">
              {trip.courier ?? 'Курьер'} · {trip.drops.map((d) => `№${d.number}`).join(' + ')}
            </h1>
            <p className="text-sm text-neutral-500">
              Забрал в {clock(trip.pickedUpAt)}
              {trip.drops.map((d) => ` → ${d.address || `№${d.number}`} в ${clock(d.deliveredAt)}`).join('')}
              {trip.back && (trip.back.returned ? ` → в ТРЦ в ${clock(trip.back.to)}` : ` → к ${clock(trip.back.to)} не вернулся`)}
            </p>
          </div>
          {trip.lines.length > 0 && (
            <ul className="rounded-2xl bg-amber-50 p-4 text-sm dark:bg-amber-950/40">
              {trip.lines.map((l) => (
                <li key={l}>• {l}</li>
              ))}
            </ul>
          )}
          {trip.noRoute && <p className="text-sm text-neutral-500">{trip.noRoute}.</p>}
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            {trip.out && (
              <span>
                <b style={{ color: OUT }}>━ К клиенту</b> {km(trip.out.km)} км ({norm(trip.out)}), {Math.round(trip.out.minutes)} мин
              </span>
            )}
            {trip.back && (
              <span>
                <b style={{ color: BACK }}>━ Обратно</b> {km(trip.back.km)} км ({norm(trip.back)}), {Math.round(trip.back.minutes)} мин
              </span>
            )}
          </div>
          <div ref={box} className="relative z-0 h-[65vh] min-h-80 w-full overflow-hidden rounded-xl" />
          <p className="text-xs text-neutral-500">
            Нажмите на точку линии — увидите время.{' '}
            {(trip.out ?? trip.back)?.roadKm == null
              ? 'Дорога всегда длиннее прямой в полтора раза, это обычно.'
              : '«Обычно» — путь до адреса по дорогам города.'}
          </p>
        </>
      )}
    </div>
  );
}
