-- The shop's own WhatsApp number, connected from Settings (Meta Embedded Signup + Coexistence).
CREATE TABLE "WhatsappConnection" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "phoneNumberId" TEXT NOT NULL,
    "businessAccountId" TEXT NOT NULL,
    "displayPhone" TEXT NOT NULL,
    "verifiedName" TEXT,
    "tokenSealed" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMPTZ(3),
    "connectedAt" TIMESTAMPTZ(3) NOT NULL,
    "subscribedAt" TIMESTAMPTZ(3),
    "contactsAskedAt" TIMESTAMPTZ(3),
    "historyAskedAt" TIMESTAMPTZ(3),
    "historyProgress" INTEGER NOT NULL DEFAULT 0,
    "historyDeclined" BOOLEAN NOT NULL DEFAULT false,
    "disconnectedAt" TIMESTAMPTZ(3),
    "disconnectReason" TEXT,

    CONSTRAINT "WhatsappConnection_pkey" PRIMARY KEY ("id")
);

-- Names saved in the shop phone's contact list, used to name WhatsApp chats.
CREATE TABLE "WhatsappContact" (
    "phoneKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "WhatsappContact_pkey" PRIMARY KEY ("phoneKey")
);
