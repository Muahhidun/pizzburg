CREATE TABLE "OrderFulfillmentChange" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "fromType" "OrderType" NOT NULL,
    "deliveryFee" INTEGER NOT NULL,
    "total" INTEGER NOT NULL,
    "address" JSONB,
    "chatId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "promptMessageId" INTEGER,
    "confirmMessageId" INTEGER,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OrderFulfillmentChange_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OrderFulfillmentChange_chatId_promptMessageId_userId_idx"
    ON "OrderFulfillmentChange"("chatId", "promptMessageId", "userId");
CREATE INDEX "OrderFulfillmentChange_orderId_idx" ON "OrderFulfillmentChange"("orderId");
CREATE INDEX "OrderFulfillmentChange_expiresAt_idx" ON "OrderFulfillmentChange"("expiresAt");
ALTER TABLE "OrderFulfillmentChange" ADD CONSTRAINT "OrderFulfillmentChange_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
