-- Wholesale prices and bills, products only for shop use, and stock used in the shop.
ALTER TYPE "MovementType" ADD VALUE 'SHOP_USE';
ALTER TABLE "Product" ADD COLUMN "wholesalePrice" DECIMAL(12,2);
ALTER TABLE "Product" ADD COLUMN "shopUseOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Bill" ADD COLUMN "wholesale" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OpenBill" ADD COLUMN "wholesale" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "StockMovement" ADD COLUMN "undoneAt" TIMESTAMPTZ(3);
