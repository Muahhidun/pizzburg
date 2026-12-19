-- 19.12.2026: точки, поставленные днём по адресам заказов до исправлений
-- поиска, завели в справочнике дома под чужими написаниями: «Московская, 67»
-- рядом с «улицей Маншук Маметовой, 67», «улица Естая Беркимбаева, 95/1»
-- рядом с «улицей Беркимбаева, 95/1». Клиент видел в подсказках оба.
-- Точку (её поставил человек по карте) переносим в настоящий дом, двойника
-- убираем. Каждая пара сверена по месту: точки в 0–20 м друг от друга.

-- «улица Естая Беркимбаева», 95/1 → «улица Беркимбаева», 95/1
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'улица Естая Беркимбаева' AND a.house = '95/1'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Беркимбаева' AND b.house = '95/1';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'улица Естая Беркимбаева' AND a.house = '95/1'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Беркимбаева' AND b.house = '95/1');

-- «Московская», 67 → «улица Маншук Маметовой», 67
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Московская' AND a.house = '67'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Маншук Маметовой' AND b.house = '67';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Московская' AND a.house = '67'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Маншук Маметовой' AND b.house = '67');

-- «9 Линейный», дом 7-2 → «улица 9-я линейная», 7
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = '9 Линейный' AND a.house = 'дом 7-2'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица 9-я линейная' AND b.house = '7';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = '9 Линейный' AND a.house = 'дом 7-2'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица 9-я линейная' AND b.house = '7');

-- «Баянаульская 32», 32 → «улица Баянаульская», 32
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Баянаульская 32' AND a.house = '32'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Баянаульская' AND b.house = '32';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Баянаульская 32' AND a.house = '32'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Баянаульская' AND b.house = '32');

-- «Мажхур Жусупа 163», 56 → «улица Машхур Жусупа», 163
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Мажхур Жусупа 163' AND a.house = '56'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Машхур Жусупа' AND b.house = '163';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Мажхур Жусупа 163' AND a.house = '56'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Машхур Жусупа' AND b.house = '163');

-- «Сатпаева», 22/4 → «улица Каныша Сатпаева», 22/4
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Сатпаева' AND a.house = '22/4'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Каныша Сатпаева' AND b.house = '22/4';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Сатпаева' AND a.house = '22/4'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Каныша Сатпаева' AND b.house = '22/4');

-- «Торайгырова», 114/2 → «улица Султанмахмута Торайгырова», 114/2
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Торайгырова' AND a.house = '114/2'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Султанмахмута Торайгырова' AND b.house = '114/2';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Торайгырова' AND a.house = '114/2'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Султанмахмута Торайгырова' AND b.house = '114/2');

-- «Энергетиков 95», 76 → «улица Энергетиков», 95
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Энергетиков 95' AND a.house = '76'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Энергетиков' AND b.house = '95';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'Энергетиков 95' AND a.house = '76'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Энергетиков' AND b.house = '95');

-- «улица Казбека Нуралина», 186 сто 4 колеса → «улица Казбека Нуралина», 186
UPDATE "Address" b SET lat = a.lat, lng = a.lng, "updatedAt" = NOW()
FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'улица Казбека Нуралина' AND a.house = '186 сто 4 колеса'
  AND b."tenantId" = a."tenantId" AND b.street = 'улица Казбека Нуралина' AND b.house = '186';
DELETE FROM "Address" a
WHERE a.source = 'MANUAL' AND a.street = 'улица Казбека Нуралина' AND a.house = '186 сто 4 колеса'
  AND EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Казбека Нуралина' AND b.house = '186');

-- Дома, которых в OSM нет: оставляем, но под правильным написанием

UPDATE "Address" a SET street = 'улица Машхур Жусупа', house = '135', "updatedAt" = NOW()
WHERE a.source = 'MANUAL' AND a.street = 'Маршхур Жусупа' AND a.house = '135'
  AND NOT EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Машхур Жусупа' AND b.house = '135');

UPDATE "Address" a SET street = 'улица Беркимбаева', house = '192Е', "updatedAt" = NOW()
WHERE a.source = 'MANUAL' AND a.street = 'улица Беркимбаева' AND a.house = '192 е'
  AND NOT EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = 'улица Беркимбаева' AND b.house = '192Е');

UPDATE "Address" a SET street = '1-й Линейный переулок', house = '2А', "updatedAt" = NOW()
WHERE a.source = 'MANUAL' AND a.street = '1-й Линейный переулок' AND a.house = '2 А'
  AND NOT EXISTS (SELECT 1 FROM "Address" b WHERE b."tenantId" = a."tenantId" AND b.street = '1-й Линейный переулок' AND b.house = '2А');
