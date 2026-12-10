/**
 * Автографик (Дом, 11.12.2026): система сама решает, кого из записавшихся
 * и откликнувшихся поставить на завтра, — по прогнозу и надёжности, без
 * человеческого фактора. Здесь только расчёт, без базы и Telegram.
 */

/** Записался сам или откликнулся на вызов — ждёт решения */
export type Candidate = {
  kind: 'ENTRY' | 'RESPONSE';
  id: string;
  courierId: string;
  startHour: number;
  endHour: number;
  /** Надёжность 0..1 — кто надёжнее, того ставим первым */
  score: number;
  status?: string;
};

export type Decision =
  | { c: Candidate; action: 'CONFIRM'; startHour: number; endHour: number }
  | { c: Candidate; action: 'RESERVE' }
  | { c: Candidate; action: 'WAIT' };

type Span = { courierId: string; startHour: number; endHour: number };

/**
 * `need[h]` — сколько курьеров нужно в час h (прогноз), `fixed` — кто уже в
 * графике. Кандидатов берём по надёжности и ставим только на часы, где не
 * хватает: записался 10–22, а нужен с 12 — ставим 12–22 («могу записать
 * с 12»). Не нужен совсем — запись в запас, отклик ждёт.
 */
export function planDay(need: number[], fixed: Span[], candidates: Candidate[]) {
  const cov = Array.from({ length: 24 }, (_, h) => fixed.filter((f) => f.startHour <= h && h < f.endHour).length);
  const mine = (courierId: string, h: number) =>
    fixed.some((f) => f.courierId === courierId && f.startHour <= h && h < f.endHour);
  const order = [...candidates].sort((a, b) => b.score - a.score || a.startHour - b.startHour || a.id.localeCompare(b.id));
  const decisions: Decision[] = [];
  const placed = new Set<string>();
  for (const c of order) {
    // Курьера уже поставили по другой записи или отклику — эту не трогаем
    if (placed.has(c.courierId)) {
      decisions.push({ c, action: 'WAIT' });
      continue;
    }
    const gaps: number[] = [];
    for (let h = c.startHour; h < c.endHour; h++) if (cov[h] < (need[h] ?? 0) && !mine(c.courierId, h)) gaps.push(h);
    if (!gaps.length) {
      decisions.push(c.kind === 'ENTRY' ? { c, action: 'RESERVE' } : { c, action: 'WAIT' });
      continue;
    }
    let a = gaps[0];
    let b = gaps[gaps.length - 1] + 1;
    // Меньше двух часов не ставим: выходить ради часа никто не будет
    const min = Math.min(2, c.endHour - c.startHour);
    while (b - a < min) {
      if (b < c.endHour) b++;
      else a--;
    }
    for (let h = a; h < b; h++) cov[h]++;
    placed.add(c.courierId);
    decisions.push({ c, action: 'CONFIRM', startHour: a, endHour: b });
  }
  const gap = need.map((n, h) => Math.max(0, (n ?? 0) - (cov[h] ?? 0)));
  return { decisions, gap };
}

/**
 * Дыры, на которые зовём: подряд идущие часы, где не хватает. Час-другой
 * без одного курьера терпим — «пусть чуть не хватает» (Дом, 11.12.2026):
 * зовём, если дыра от двух часов.
 */
export function gapSpans(gap: number[], minHours = 2) {
  const spans: { startHour: number; endHour: number; needed: number }[] = [];
  let h = 0;
  while (h < 24) {
    if ((gap[h] ?? 0) <= 0) {
      h++;
      continue;
    }
    const start = h;
    let needed = 0;
    while (h < 24 && (gap[h] ?? 0) > 0) needed = Math.max(needed, gap[h++]);
    if (h - start >= minHours) spans.push({ startHour: start, endHour: h, needed });
  }
  return spans;
}

/**
 * Надёжность — невидимые баллы (Дом, 11.12.2026). Вышел по графику +1,
 * не пришёл −3, отказался накануне −1. Новичок — 2/3: выше подводящих,
 * ниже проверенных.
 */
export function reliabilityScore(s: { worked: number; noShows: number; lateNo: number }) {
  return (s.worked + 2) / (s.worked + 3 + 3 * s.noShows + s.lateNo);
}

/** Ниже — первым вызовам не зовём, мягко предупреждаем */
export const LOW_RELIABILITY = 0.5;

export function hoursList(spans: { startHour: number; endHour: number; needed: number }[]) {
  return spans.map((s) => `${s.startHour}:00–${s.endHour}:00 — ${s.needed} кур.`).join(', ');
}
