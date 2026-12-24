CREATE TABLE "mailboxes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"space_id" uuid NOT NULL,
	"user_id" text,
	"room_id" uuid,
	"address" text NOT NULL,
	"name" text,
	"username" text NOT NULL,
	"password" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "mailboxes_owner" CHECK (num_nonnulls("mailboxes"."user_id", "mailboxes"."room_id") = 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "mailboxes_address" ON "mailboxes" USING btree (lower("address"));--> statement-breakpoint
CREATE INDEX "mailboxes_user" ON "mailboxes" USING btree ("user_id","id") WHERE "mailboxes"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "mailboxes_room" ON "mailboxes" USING btree ("room_id","id") WHERE "mailboxes"."room_id" is not null;--> statement-breakpoint
CREATE INDEX "mailboxes_space" ON "mailboxes" USING btree ("space_id","id");