CREATE TABLE "sends" (
	"mailbox_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"client_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"message_id" text NOT NULL,
	"state" text NOT NULL,
	"rejected" integer[] DEFAULT '{}' NOT NULL,
	"saved_to_sent" boolean,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "sends_mailbox_id_author_id_client_id_pk" PRIMARY KEY("mailbox_id","author_id","client_id"),
	CONSTRAINT "sends_state" CHECK ("sends"."state" in ('sending', 'sent', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "sends" ADD CONSTRAINT "sends_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sends_author" ON "sends" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "sends_created" ON "sends" USING btree ("created_at");