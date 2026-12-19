-- 19.12.2026: две точки, сохранённые до исправления поиска, завели двойников
-- домов, которые в справочнике уже были. Точку (её поставил человек по карте)
-- переносим в настоящий дом, двойника убираем; настоящего нет — переименовываем.

-- «улица Машхур Жусуп 46», 46 → «улица Машхур Жусупа», 46
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'улица Машхур Жусуп 46' AND a.house = '46'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Машхур Жусупа' AND b.house = '46';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'улица Машхур Жусуп 46' AND a.house = '46'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Машхур Жусупа' AND b.house = '46');
UPDATE "Address" SET street = 'улица Машхур Жусупа', "updatedAt" = NOW()
WHERE source = 'MANUAL' AND street = 'улица Машхур Жусуп 46' AND house = '46';

-- «Маншук Маметова», 54/3 — двойник «улицы Маншук Маметовой», 54/3
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Маншук Маметова' AND a.house = '54/3'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Маншук Маметовой' AND b.house = '54/3';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Маншук Маметова' AND a.house = '54/3'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Маншук Маметовой' AND b.house = '54/3');
