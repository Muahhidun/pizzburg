-- Зона «За железной дорогой» для PizzBurg (владелец, 02.01.2027).
-- Разовая запись в настройки одного заведения: дальше зону меняют в админке
-- («Настройки» → «Зоны с особой ценой»). Если зоны уже заведены — не трогаем.
UPDATE "Tenant"
SET "settings" = "settings" || jsonb_build_object('deliveryZones', $zones$[
  {
    "id": "rail",
    "name": "За железной дорогой",
    "streets": [
      "207 квартал",
      "улица Деповская",
      "улица Станционная",
      "улица Угольная",
      "улица Путейская",
      "улица Локомотивная",
      "улица Транспортная",
      "улица Узловая"
    ],
    "fee": 1000,
    "courierPay": 1200,
    "prepayOnly": true,
    "isActive": true
  }
]$zones$::jsonb)
WHERE "slug" = 'pizzburg'
  AND jsonb_typeof("settings") = 'object'
  AND COALESCE("settings"->'deliveryZones', '[]'::jsonb) = '[]'::jsonb;
