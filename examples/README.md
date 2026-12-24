# Example

A complete Roomtree installation for your own computer, with a page to try it out. You need Docker with
Compose v2, and the ports 3700 to 3704 and 3710 must be free. Run this in the root of the repository:

```console
docker compose -f examples/compose.yaml up --build --wait
```

Then open <http://localhost:3710>.

> [!WARNING]
> **Never deploy the sample backend.** Its `/token` route has no login: anyone who reaches it can be
> anyone, with any role. Compose publishes it only on `127.0.0.1`.

## What to try

| Session | Room     | Role     | Sees                                      |
| ------- | -------- | -------- | ----------------------------------------- |
| 1 Ada   | `acme`   | `admin`  | General and the private room Management   |
| 2 Ben   | `acme`   | `member` | General and the private room Management   |
| 3 Cleo  | `acme`   | `member` | General only                              |
| 4 Dan   | `globex` | `member` | nothing of `acme`: he is another customer |

1. As Ada, write in General. Open a second window as Ben and answer. Messages, edits, deletions and unread
   counts arrive as they happen. Stop chat with `docker compose -f examples/compose.yaml stop chat`: both windows say
   that the connection is lost. After `start chat` they go on, and nothing is missing.
2. As Ada, open Management and its Drive tab. Save our example files and send one to General.
3. As Ada, open the Mail tab. She has a mailbox of her own, and General shares another one. Read the
   message that attacks its reader: nothing happens. Save the attachment of an order to Management. Write
   to `general@example.test` with a file of the open room, and answer as Cleo. The mail server delivers only to `ada@example.test` and `general@example.test`, never to the internet.
4. As Cleo, open General. The message is there, but the file is unavailable: it belongs to a room that
   she cannot see. In the Mail tab she finds only the mailbox of General.
5. As Ada, open General and choose "Add to task" next to a message. Assign the task to Ben. He finds it in
   his Tasks tab in any room, opens the message from it and finishes it. Add a file and a private email of
   Ada to a task of General too: Cleo sees that the email is attached, but not what it says.

The page uploads only its own two files. Next to what you do, it shows the HTTP requests and the answers.
It leaves out the small ones in the background, such as for names and for marking messages as read.

To remove everything again:

```console
docker compose -f examples/compose.yaml down --volumes
```

## How it is made

- [`backend/server.js`](backend/server.js) signs the tokens and serves the page, and
  [`backend/mailboxes.js`](backend/mailboxes.js) assigns the mailboxes.
- [`mail-server.sh`](mail-server.sh) generates the passwords and fills the mailboxes from [`mail`](mail).
- [`backend/page`](backend/page) is plain HTML, CSS and JavaScript with the
  [SDK](../packages/sdk/README.md), without a framework or a bundler. Start with
  [`app.js`](backend/page/app.js).
- `pnpm test:example` plays the story in Google Chrome while the example runs.

The font Figtree is under the [SIL Open Font License](backend/page/figtree-LICENSE.txt).
