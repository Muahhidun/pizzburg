-- Опрос «Вы ещё ездите?»: который раз подряд спрашиваем (до трёх, потом архив)
ALTER TABLE "Courier" ADD COLUMN "activityRound" INTEGER NOT NULL DEFAULT 0;
