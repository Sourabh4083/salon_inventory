-- Orders: delivery charge per order, and the exact amount paid per line.
ALTER TABLE "PurchaseOrder" ADD COLUMN "deliveryCharge" DECIMAL(12,2);
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "lineTotal" DECIMAL(12,2);
