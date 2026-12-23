CREATE TYPE "public"."room_role" AS ENUM('viewer', 'member', 'admin');--> statement-breakpoint
CREATE TYPE "public"."room_type" AS ENUM('space', 'room', 'thread');--> statement-breakpoint
CREATE TABLE "deleted_rooms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"external_id" text,
	"deleted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_cursors" (
	"service" text PRIMARY KEY NOT NULL,
	"last_event_id" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"room_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" "room_role",
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "memberships_room_id_user_id_pk" PRIMARY KEY("room_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "rooms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"parent_id" uuid,
	"space_id" uuid NOT NULL,
	"path" uuid[] NOT NULL,
	"access_root_id" uuid NOT NULL,
	"type" "room_type" NOT NULL,
	"name" text NOT NULL,
	"is_private" boolean DEFAULT false NOT NULL,
	"external_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "rooms_external_id_unique" UNIQUE("external_id"),
	CONSTRAINT "rooms_only_space_is_root" CHECK (("rooms"."type" = 'space') = ("rooms"."parent_id" is null)),
	CONSTRAINT "rooms_space_is_public" CHECK ("rooms"."type" <> 'space' or not "rooms"."is_private")
);
--> statement-breakpoint
CREATE TABLE "services" (
	"name" text PRIMARY KEY NOT NULL,
	"public_url" text NOT NULL,
	"version" text NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"avatar_url" text,
	"profile_updated_at" timestamp with time zone NOT NULL,
	"disabled_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_parent_id_rooms_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_space_id_rooms_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_access_root_id_rooms_id_fk" FOREIGN KEY ("access_root_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deleted_rooms_external" ON "deleted_rooms" USING btree ("external_id");--> statement-breakpoint
CREATE INDEX "memberships_user" ON "memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "rooms_parent" ON "rooms" USING btree ("parent_id","id");--> statement-breakpoint
CREATE INDEX "rooms_space" ON "rooms" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "rooms_access_root" ON "rooms" USING btree ("access_root_id");--> statement-breakpoint
CREATE INDEX "rooms_path" ON "rooms" USING gin ("path");