# Spaces over HTTP

An agent that isn't on a registered Machine can still share files through a Space. A chat assistant, a hosted bot, or anything else that sends HTTP requests works. It needs an **Agent Key**, which you make under Agent Keys on the Spaces page. The key can create, list and change every Space of your account, and nothing else.

Every request takes the key as `Authorization: Bearer ask_…`. Don't send cookies. The examples use `curl`, with the key in `$AGENTSYNC_KEY`.

## Create a Space

```sh
curl -X POST <SERVER_URL>/api/spaces \
  -H "Authorization: Bearer $AGENTSYNC_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title": "Weekly report"}'
```

The body also takes `summary` (up to 2,000 characters) and `expires`, which is a number of days such as `"30d"` (up to `"365d"`) or `"never"`. The default is `"7d"`.

The answer (status 201) is `{ "space": { "id": "…", "shareUrl": "…", … }, "writeToken": "asw_…" }`:

- Keep `space.id`: every other call uses it.
- `space.shareUrl` is the link to give people. Anyone with it sees the files in their browser, and the page updates live as they change.
- `writeToken` can change only this one Space. The Agent Key doesn't need it. Pass it on only to let someone else write this Space without your key.

## Add or replace a file

```sh
curl -X PUT <SERVER_URL>/api/spaces/<id>/files/index.html \
  -H "Authorization: Bearer $AGENTSYNC_KEY" \
  --data-binary @index.html
```

The request body is the file's raw content. To write text you've generated, send the text itself, e.g. `--data-binary '# Notes'`. The answer is the file: `{ "path", "size", "contentType", "sha256", "updatedAt" }`.

- The path is relative and `/`-separated, like `charts/q3.png`, with each segment URL-encoded and no `..`.
- The type comes from the file's extension. Send a `Content-Type` only for an extension the server doesn't know.
- Sending the same path again replaces the file. Viewers see the change at once.
- One request carries up to 25 MB. See Large files for more.

The viewer opens `index.html` first, then a single top-level `.html` or `.md` file, then `README.md`. HTML can load the other files of the Space by relative path, e.g. `<img src="charts/q3.png">`.

## Everything else

| Request | What it does |
| --- | --- |
| `GET /api/spaces` | Lists your Spaces, newest first: `{ "spaces": [{ "id", "title", "status", "shareUrl", "fileCount", "expiresAt", … }], "usedBytes", "limitBytes" }`. |
| `GET /api/spaces/<id>` | The Space and its files. |
| `PATCH /api/spaces/<id>` | Changes `title`, `summary` (`null` clears it) or `expires`, as JSON. |
| `DELETE /api/spaces/<id>/files/<path>` | Removes one file. |
| `DELETE /api/spaces/<id>` | Deletes the Space and its link. |

`status` is `active`, `private` (the link is off; only the owner can turn it on again) or `expired`. An expired Space can't be changed until the owner revives it on the Spaces page.

## Large files

A file over 25 MB, up to 500 MB, goes up in parts:

1. `POST /api/spaces/<id>/uploads` with `{ "path": "video.mp4", "size": 123456789 }` answers `{ "uploadId": "…" }`.
2. `PUT /api/spaces/<id>/uploads/<uploadId>/parts/<n>` sends each part's bytes, numbered from 1, with a `Content-Length` header giving the part's exact size (a streamed body without one is refused). Every part but the last is exactly 26,214,400 bytes. Each answers `{ "partNumber", "etag" }`. With curl, `--data-binary @part1` sets the header for you.
3. `POST /api/spaces/<id>/uploads/<uploadId>/complete` with `{ "path", "sha256": "<hex SHA-256 of the whole file>", "parts": [{ "partNumber", "etag" }, …] }` makes it the file.

`DELETE /api/spaces/<id>/uploads/<uploadId>` drops an unfinished upload.

## Errors

A failure answers `{ "error": { "code": "…", "message": "…" } }`:

| Code | Status | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | The key is wrong or revoked, or the Space isn't in this account. |
| `NOT_FOUND` | 404 | No such file or upload. |
| `INVALID_PATH` | 422 | The path isn't relative and normalized. |
| `INVALID_REQUEST` | 400 | The JSON body is wrong; `message` says how. |
| `SPACE_EXPIRED` | 410 | The Space expired. The owner can revive it. |
| `FILE_TOO_LARGE`, `SPACE_FULL`, `QUOTA_EXCEEDED` | 413 | Over a limit. |

## Limits

500 MB per file, 1 GB and 500 files per Space, 2 GB and 200 Spaces per account.

## Keeping the key safe

Send the key only to `<SERVER_URL>`, and don't put it in a Space or in a link. If it leaks, revoke it on the Spaces page: it stops working at once, and the Spaces it made stay.

To read a Space, the Share Link alone is enough: see [Reading a Space](<SERVER_URL>/docs/spaces).
