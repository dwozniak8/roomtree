CREATE TYPE "public"."task_state" AS ENUM('todo', 'done');--> statement-breakpoint
CREATE TABLE "attachments" (
	"task_id" uuid NOT NULL,
	"room_id" uuid NOT NULL,
	"type" text NOT NULL,
	"id" text NOT NULL,
	"added_by" text,
	"added_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "attachments_task_id_type_id_pk" PRIMARY KEY("task_id","type","id")
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"room_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" "task_state" DEFAULT 'todo' NOT NULL,
	"assignee_id" text,
	"author_id" text,
	"client_id" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"done_at" timestamp (3) with time zone,
	"done_by" text
);
--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_thing" ON "attachments" USING btree ("type","id","room_id","task_id");--> statement-breakpoint
CREATE INDEX "tasks_room" ON "tasks" USING btree ("room_id","id");--> statement-breakpoint
CREATE INDEX "tasks_room_todo" ON "tasks" USING btree ("room_id","id") WHERE "tasks"."state" = 'todo';--> statement-breakpoint
CREATE INDEX "tasks_room_done" ON "tasks" USING btree ("room_id","done_at","id") WHERE "tasks"."state" = 'done';--> statement-breakpoint
CREATE INDEX "tasks_assignee" ON "tasks" USING btree ("assignee_id","room_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_client" ON "tasks" USING btree ("room_id",coalesce("author_id", ''),"client_id");