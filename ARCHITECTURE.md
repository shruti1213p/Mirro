# Mirro: Architecture

Mirro is a whiteboard where many people can edit the same board at the same time. It also has a few AI tools that help organise the board.

## How the pieces fit

```
Browser (React + Konva canvas)
   |  Yjs document, saved offline in IndexedDB
   |
   |-- WebSocket --> Sync server (port 4001)  --> Database
   |
   |-- HTTP ------> API server  (port 4000)  --> Database
                        |
                        +--> AI worker --> AI provider
```

- **Web client:** the canvas, tools, undo/redo, comments and cursors. Hosted on Vercel.
- **Sync server:** keeps each board's shared document and passes changes between users.
- **API server:** creates boards, saves snapshots and starts AI jobs.
- **AI worker:** does the slow AI work in the background so the page never freezes.

## The shared board

I used Yjs, which is a CRDT. Each board is one Yjs document with two maps:

- `objects`: every shape, sticky note, text box, connector and frame
- `comments`: a list of comments for each object

Each object is its own small map (`x`, `y`, `w`, `h`, `text`, `fill` and so on), not one big blob. I did this on purpose so that two people can change different things on the same object without overwriting each other.

## What happens when two people edit at once

- **Different fields:** one person moves a note while another changes its colour. Both changes stay.
- **Same field:** two people move the same note at the same moment. Yjs picks one result using the edit IDs, not the clock. Every browser picks the same one, so everyone ends up with the same board.
- **Delete and edit:** if someone deletes an object, edits to it are dropped.
- **Offline:** the browser keeps a copy in IndexedDB. When the connection comes back, it sends only what the server is missing, and the two sides merge.

## Saving and history

<!-- TODO: check this section matches the real backend code -->
The server stores every update it receives. From time to time it combines the old updates into one snapshot and deletes the originals, so the database stays small. Loading a board means reading the latest snapshot and then the updates after it.

Version history uses separate saved snapshots that are never deleted by this clean-up. Restoring one puts that state back onto the live board, so everyone sees it.

## Cursors

Names and cursor positions go through Yjs awareness. They are not saved in the document. I send them at most about every 65 ms to avoid flooding the connection.

## AI tools

Cluster stickies, text to diagram, summarise and critique all work the same way:

1. The browser asks the API to start a job and gets a job ID back.
2. The worker does the job in the background.
3. The browser checks the job every 0.4 seconds and shows its progress.
4. When it finishes, the result is written into the Yjs document, so it appears for everyone like a normal edit.

<!-- TODO: explain how AI undo works in your code -->
Undo is the tricky part. Yjs undo only covers changes made by your own browser, and AI edits come from the server. So the AI result is written as a single change, and I track which objects it touched so that one action can undo all of them.

## Permissions

<!-- TODO: describe the real login and roles, or say what is missing -->
There are four roles: owner, editor, commenter and viewer. The sync server checks the user's token when they connect. Commenters and viewers are read-only on the server, not just hidden in the UI.

## Speed

Only objects near the visible part of the canvas are drawn. This keeps panning smooth on large boards.

## Trade-offs

- I picked Yjs over Automerge because it is smaller and has ready-made WebSocket and offline support.
- Checking AI progress by polling is simple, but a WebSocket push would use fewer requests.
- Each object being a separate map uses a bit more memory, but it avoids lost edits.

## What I would do next

- Run two sync servers with Redis so more people can connect.
- Redraw only the objects that changed, instead of the whole list.
- Add automated tests for six people editing together and for offline merging.
