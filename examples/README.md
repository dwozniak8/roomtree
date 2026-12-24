# Example

A complete Roomtree installation for your own computer, with a page to try it out. You need Docker with
Compose v2, and the ports 3700, 3701, 3702 and 3710 must be free. Run this in the root of the repository:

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

1. As Ada, write in General. Open a second window as Ben and answer.
2. As Ada, open Management and its Drive tab. Save our example files and send one to General.
3. As Cleo, open General. The message is there, but the file is unavailable: it belongs to a room that
   she cannot see.

The page uploads only its own two files. Next to what you do, it shows the HTTP requests and the answers.
It leaves out the small ones in the background, such as for names and for marking messages as read.

To remove everything again:

```console
docker compose -f examples/compose.yaml down --volumes
```

## How it is made

- [`backend/server.js`](backend/server.js) signs the tokens and serves the page.
- [`backend/page`](backend/page) is plain HTML, CSS and JavaScript with the
  [SDK](../packages/sdk/README.md), without a framework or a bundler. Start with
  [`app.js`](backend/page/app.js).
- `pnpm test:example` plays the story in Google Chrome while the example runs.

The font Figtree is under the [SIL Open Font License](backend/page/figtree-LICENSE.txt).
