ALTER TABLE "PosterAccount" ALTER COLUMN "preorderLeadMin" SET DEFAULT 30;
UPDATE "PosterAccount" SET "preorderLeadMin" = 30
WHERE "kind" = 'WDRINK' AND "preorderLeadMin" = 15;
