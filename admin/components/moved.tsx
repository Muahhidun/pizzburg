'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Страница переехала при перестройке админки (Дом, 20.12.2026): старые
 * ссылки и закладки ведут на новое место
 */
export function Moved({ to }: { to: string }) {
  const router = useRouter();
  useEffect(() => router.replace(to), [router, to]);
  return <p className="text-neutral-500">Страница переехала — открываем…</p>;
}
