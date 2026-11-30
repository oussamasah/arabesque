CREATE TABLE "drawer_withdrawals" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"business_day" date NOT NULL,
	"amount_millimes" bigint NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"created_by" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
