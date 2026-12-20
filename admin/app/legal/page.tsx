'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

type DocType = 'OFFER' | 'PRIVACY' | 'REQUISITES';

interface LegalDoc {
  type: DocType;
  version: number;
  title: string;
  content: string;
  publishedAt: string;
}

interface HistoryItem {
  id: string;
  version: number;
  title: string;
  isCurrent: boolean;
  publishedAt: string;
}

interface LegalResponse {
  current: LegalDoc[];
  history: Record<DocType, HistoryItem[]>;
}



const DOC_LABELS: Record<DocType, { title: string; hint: string }> = {
  OFFER: {
    title: 'Публичная оферта',
    hint: 'Условия заказа и доставки. Клиент соглашается при оформлении.',
  },
  PRIVACY: {
    title: 'Политика конфиденциальности',
    hint: 'Обязательна для ревью App Store и Google Play.',
  },
  REQUISITES: {
    title: 'Реквизиты',
    hint: 'Название юрлица, БИН, адрес, контакты. Согласия не требует.',
  },
};


export default function LegalPage() {
  const [legal, setLegal] = useState<LegalResponse | null>(null);
  const [toast, setToast] = useState('');

  const load = useCallback(async () => {
    setLegal(await api.get<LegalResponse>('/admin/legal'));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const flash = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(''), 2500);
  };

  if (!legal) return <p className="text-neutral-500">Загрузка…</p>;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">Документы</h1>
        <p className="text-sm text-neutral-500">
          Оферта и политика нужны для публикации в сторах. Причины и отчёт по
          отменам — в «Отчёты → Отмены».
        </p>
      </div>

      {(['OFFER', 'PRIVACY', 'REQUISITES'] as DocType[]).map((type) => (
        <DocumentCard
          key={type}
          type={type}
          current={legal.current.find((d) => d.type === type) ?? null}
          history={legal.history[type] ?? []}
          onSaved={async (msg) => {
            await load();
            flash(msg);
          }}
        />
      ))}


      {toast && (
        <div className="fixed bottom-4 left-1/2 z-30 -translate-x-1/2 rounded-xl bg-black px-4 py-2 text-sm text-white shadow-lg dark:bg-white dark:text-black">
          {toast}
        </div>
      )}
    </div>
  );
}

function DocumentCard({
  type,
  current,
  history,
  onSaved,
}: {
  type: DocType;
  current: LegalDoc | null;
  history: HistoryItem[];
  onSaved: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(current?.title ?? DOC_LABELS[type].title);
  const [content, setContent] = useState(current?.content ?? '');
  const [busy, setBusy] = useState(false);

  const publish = async () => {
    setBusy(true);
    try {
      await api.post('/admin/legal', { type, title, content });
      setOpen(false);
      onSaved(`Опубликована новая редакция: ${DOC_LABELS[type].title}`);
    } catch (e) {
      onSaved((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">{DOC_LABELS[type].title}</h2>
          <p className="text-sm text-neutral-500">{DOC_LABELS[type].hint}</p>
        </div>
        <div className="flex items-center gap-2">
          {current ? (
            <span className="rounded-lg bg-emerald-50 px-2 py-1 text-xs text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
              опубликован · ред. {current.version}
            </span>
          ) : (
            <span className="rounded-lg bg-red-50 px-2 py-1 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
              не опубликован
            </span>
          )}
          <button
            onClick={() => {
              setTitle(current?.title ?? DOC_LABELS[type].title);
              setContent(current?.content ?? '');
              setOpen(!open);
            }}
            className="rounded-xl border border-black/10 px-3 py-1.5 text-sm dark:border-white/15"
          >
            {open ? 'Свернуть' : current ? 'Новая редакция' : 'Опубликовать'}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-4 space-y-3">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Заголовок документа"
            className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
          />
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={14}
            placeholder="Текст документа (поддерживается Markdown)"
            className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 font-mono text-sm dark:border-white/15"
          />
          <p className="text-xs text-neutral-400">
            Публикация создаёт новую версию, предыдущая сохраняется в истории.
            Для оферты и политики согласие клиентов будет запрошено заново.
          </p>
          <button
            onClick={publish}
            disabled={busy || content.trim().length < 10}
            className="rounded-xl bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-40 dark:bg-white dark:text-black"
          >
            {busy ? 'Публикуем…' : 'Опубликовать редакцию'}
          </button>
        </div>
      )}

      {history.length > 0 && (
        <div className="mt-3 border-t border-black/5 pt-3 text-sm dark:border-white/10">
          <div className="mb-1 text-xs text-neutral-500">История</div>
          {history.slice(0, 5).map((h) => (
            <div key={h.id} className="flex items-center gap-2 py-0.5">
              <span className="w-14 shrink-0 text-neutral-400">ред. {h.version}</span>
              <span className="min-w-0 flex-1 truncate">{h.title}</span>
              <span className="shrink-0 text-neutral-400">
                {new Date(h.publishedAt).toLocaleDateString('ru-RU')}
              </span>
              {h.isCurrent && (
                <span className="shrink-0 text-xs text-emerald-600">текущая</span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
