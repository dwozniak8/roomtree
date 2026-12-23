CREATE TABLE "mentions" (
	"message_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "mentions_message_id_user_id_pk" PRIMARY KEY("message_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"room_id" uuid NOT NULL,
	"number" bigint NOT NULL,
	"change_number" bigint NOT NULL,
	"author_id" text,
	"client_id" text,
	"text" text NOT NULL,
	"metadata" jsonb,
	"thread_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "room_state" (
	"room_id" uuid PRIMARY KEY NOT NULL,
	"last_number" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "room_users" (
	"room_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"following" boolean,
	"read_number" bigint,
	CONSTRAINT "room_users_room_id_user_id_pk" PRIMARY KEY("room_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_room_id_room_state_room_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."room_state"("room_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mentions_user" ON "mentions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_number" ON "messages" USING btree ("room_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_change" ON "messages" USING btree ("room_id","change_number");--> statement-breakpoint
CREATE INDEX "messages_created" ON "messages" USING btree ("room_id","created_at","number");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_client" ON "messages" USING btree ("room_id",coalesce("author_id", ''),"client_id");--> statement-breakpoint
CREATE INDEX "messages_thread" ON "messages" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "room_users_user" ON "room_users" USING btree ("user_id");