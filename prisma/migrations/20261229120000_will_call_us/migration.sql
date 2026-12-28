-- "We will call you": a lead without a date (Calls page and WhatsApp chat). Only adds values.
ALTER TYPE "EnquiryStatus" ADD VALUE 'WILL_CALL';
ALTER TYPE "CallResult" ADD VALUE 'WILL_CALL';
