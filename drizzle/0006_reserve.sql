ALTER TABLE "stock_items" ADD COLUMN "reserve_qty_base" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE "stock_reserve_movements" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"stock_item_id" bigint NOT NULL,
	"delta_base" bigint NOT NULL,
	"type" text NOT NULL,
	"ref_type" text,
	"ref_id" text,
	"note" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "stock_reserve_movements" ADD CONSTRAINT "stock_reserve_movements_stock_item_id_stock_items_id_fk" FOREIGN KEY ("stock_item_id") REFERENCES "public"."stock_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_reserve_item_ts" ON "stock_reserve_movements" USING btree ("stock_item_id","ts");
