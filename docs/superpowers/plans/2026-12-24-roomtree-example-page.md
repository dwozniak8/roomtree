# Example page

**Issue:** [#36](https://github.com/roomtree-dev/roomtree/issues/36). **Needs:** [attachments in chat](2026-12-24-roomtree-attachments.md).

A record of what was built and decided. [The README of the example](../../../examples/README.md) says how to use it.

## Decisions

- **The sample backend serves the page,** with the package `sirv`. The image is built from the root of the repository, because the page uses the SDK from it. The browser loads the modules of the SDK directly, with an import map.
- **The box has a role next to the name and the room.** The issue names only two fields, but the backend also decides the role, and `viewer` shows how a refused action looks.
- **Ada, Ben and Cleo share the space `acme`; Dan belongs to `globex`.** Cleo is not in the private room, and Dan shows that customers are separate.
- **The page creates the rooms, as Ada,** when they are missing. It finds them by `metadata`, because names are not unique. The backend would need a server key for this.
- **One button saves two files:** a picture, shown inline, and a CSV document, which drive offers only as a download.
- **No file input, no drop and no paste.** This is a rule of the page, not a protection: with a token, anyone on this computer can call drive directly.
- **A Content Security Policy** allows only the page's own scripts and connections to chat and drive. Text of other people goes in with `textContent` or as text nodes only.
- **People and the chosen session are kept in the browser,** the session per window, so that two windows can be two people.
- **`pnpm test:example` is separate from `pnpm test`,** because it needs the running example. CI has a job for it.
- **A person opens only after the rooms are prepared.** Otherwise the page filled in the form a second time and lost what the visitor had chosen; a test holds the preparation back to check this.

- **A message is visible before its files and names are loaded.** If drive or the list of members fails, only those are missing, and the page asks again in the next round.
- **The page tries again by itself** when the services are not running yet, and asks once for a new token after a `401`.
- **The sample backend answers only for `localhost:3710` and `127.0.0.1:3710`.** Otherwise a website could point its own name to this computer (DNS rebinding) and get tokens. Only the public keys are for everyone, because the services load them under the name of the container.
- **Two browsers that open a fresh installation together create the rooms twice.** The page then uses the oldest room of each purpose and hides the copy, which stays empty.
- **The sample backend is a package of the workspace,** so the lockfile pins what it installs and the license check covers it.

## Left for later

- Live delivery (plan 2B) replaces asking every 3 seconds.
- The page shows the latest 50 messages and 20 files, and two levels of rooms. It has no threads, editing or deleting.
