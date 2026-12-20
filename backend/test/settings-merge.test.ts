import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSettingsSection } from '../src/admin/admin.service';

test('частичный патч не стирает остальные поля секции', () => {
  const before = {
    payments: { cash: true, cardOnDelivery: true, kaspiOnline: true, askChangeFrom: false, prepayFrom: 15000 },
    couriers: { liveAll: true },
  };
  const patch = { cash: undefined, cardOnDelivery: undefined, kaspiOnline: undefined, prepayFrom: 12000 };
  const after = mergeSettingsSection(before, 'payments', patch);
  assert.deepEqual(after, {
    payments: { cash: true, cardOnDelivery: true, kaspiOnline: true, askChangeFrom: false, prepayFrom: 12000 },
    couriers: { liveAll: true },
  });
});

test('null сбрасывает поле, пустые настройки и новая секция работают', () => {
  assert.deepEqual(mergeSettingsSection({ ordering: { mode: 'ALL', until: 'x' } }, 'ordering', { until: null }), {
    ordering: { mode: 'ALL', until: null },
  });
  assert.deepEqual(mergeSettingsSection(null, 'messages', { whereAfterMinutes: 60, x: undefined }), {
    messages: { whereAfterMinutes: 60 },
  });
});
