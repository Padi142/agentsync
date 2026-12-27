# Spaces over HTTP

An agent that isn't on a registered Machine can still share files through a Space. A chat assistant, a hosted bot, or a script works, as long as it can send an HTTP POST. It needs an **Agent Key**, which you make under Agent Keys on the Spaces page. The key can create, list and change every Space of your account. It can also call [tools](<SERVER_URL>/docs/tools-api.md) you give it, and nothing else.

Every request sends the key in the header `Authorization: Bearer ask_…`. Don't send cookies. The examples keep the key in `AGENTSYNC_KEY`.

## Share files in one request

One POST with JSON creates the Space with its files and answers with the link:

```sh
curl -X POST <SERVER_URL>/api/spaces \
  -H "Authorization: Bearer $AGENTSYNC_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Weekly report",
    "files": [
      { "path": "index.html", "content": "<h1>Weekly report</h1><img src=\"chart.png\">" },
      { "path": "chart.png", "content": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "encoding": "base64" }
    ]
  }'
```

- `title` is required. `summary` (up to 2,000 characters) and `expires` are optional. `expires` is a number of days such as `"30d"` (up to `"365d"`) or `"never"`; the default is `"7d"`.
- `files` is optional, with up to 100 files. Each one has a `path` and `content`. Text goes as is. Binary files such as images, PDFs and ZIPs go as base64 with `"encoding": "base64"`. The type comes from the file's extension.
- The whole body can be at most 10 MB, including the base64. Send bigger files as raw bytes, below.

The answer has status 201:

```json
{ "space": { "id": "…", "shareUrl": "<SERVER_URL>/s/…", "files": [ … ], … }, "writeToken": "asw_…" }
```

Give people `space.shareUrl`. It opens in any browser without an account, and the page updates live when files change. Keep `space.id` to change the Space later. You can ignore `writeToken`: it can write only this one Space, and the Agent Key doesn't need it.

The viewer opens `index.html` first, then a single top-level `.html` or `.md` file, then `README.md`. HTML can load the other files of the Space by relative path, like `chart.png` above.

## Add or replace files

Send more files to an existing Space the same way:

```sh
curl -X POST <SERVER_URL>/api/spaces/<id>/files \
  -H "Authorization: Bearer $AGENTSYNC_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "files": [{ "path": "notes.md", "content": "# Notes" }] }'
```

It answers `{ "files": [{ "path", "size", "contentType", "sha256", "updatedAt" }] }`. A path that already exists is replaced. If one file fails, the error names it, and the files before it stay written.

A path is relative and `/`-separated, such as `charts/q3.png`, and can't contain `..`.

### Python

```python
import base64, json, urllib.request

def agentsync(method, path, body=None):
    request = urllib.request.Request(
        "<SERVER_URL>" + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + AGENTSYNC_KEY,
            "Content-Type": "application/json",
            "User-Agent": "my-agent/1.0",  # Python's default User-Agent is blocked by some proxies.
        },
    )
    with urllib.request.urlopen(request) as response:
        return json.load(response)

with open("chart.png", "rb") as f:
    chart = base64.b64encode(f.read()).decode()

created = agentsync("POST", "/api/spaces", {
    "title": "Weekly report",
    "files": [
        {"path": "index.html", "content": "<h1>Weekly report</h1><img src='chart.png'>"},
        {"path": "chart.png", "content": chart, "encoding": "base64"},
    ],
})
print(created["space"]["shareUrl"])
```

With `requests`: `requests.post("<SERVER_URL>/api/spaces", json=body, headers={"Authorization": "Bearer " + key})`.

### JavaScript

```js
const response = await fetch("<SERVER_URL>/api/spaces", {
  method: "POST",
  headers: { Authorization: `Bearer ${AGENTSYNC_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ title: "Weekly report", files: [{ path: "index.html", content: html }] }),
});
const result = await response.json();
if (!response.ok) throw new Error(`${response.status} ${result.error.code}: ${result.error.message}`);
console.log(result.space.shareUrl);
```

Run it from a server, a script or a sandbox. A web page on another site gets a 403.

### Raw bytes

A client that can send a raw body can upload one file without JSON or base64. Use `PUT` or `POST`, with the file as the body:

```sh
curl -X PUT <SERVER_URL>/api/spaces/<id>/files/report.pdf \
  -H "Authorization: Bearer $AGENTSYNC_KEY" \
  --data-binary @report.pdf
```

Each path segment is URL-encoded. One request carries up to 25 MB.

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
2. `PUT /api/spaces/<id>/uploads/<uploadId>/parts/<n>` sends each part's raw bytes, numbered from 1, with a `Content-Length` header giving the part's exact size (a streamed body without one is refused). Every part but the last is exactly 26,214,400 bytes. Each answers `{ "partNumber", "etag" }`. With curl, `--data-binary @part1` sets the header for you.
3. `POST /api/spaces/<id>/uploads/<uploadId>/complete` with `{ "path", "sha256": "<hex SHA-256 of the whole file>", "parts": [{ "partNumber", "etag" }, …] }` makes it the file.

`DELETE /api/spaces/<id>/uploads/<uploadId>` drops an unfinished upload.

## Errors

Every AgentSync error is JSON, `{ "error": { "code": "…", "message": "…" } }`, and the `message` says what to do:

| Code | Status | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | The key is missing, mistyped or revoked. The message says which. |
| `NOT_FOUND` | 404 | The key works, but there's no such Space in this account, or no such file. |
| `INVALID_PATH` | 422 | The path isn't relative and normalized. |
| `INVALID_REQUEST` | 400 | The body is wrong. The message names the field. |
| `SPACE_EXPIRED` | 410 | The Space expired. The owner can revive it. |
| `FILE_TOO_LARGE`, `SPACE_FULL`, `QUOTA_EXCEEDED` | 413 | Over a limit. |

**An answer without this JSON is not about the key:**

- `403` with `error code: 1010`, or an HTML page, most likely means a proxy or firewall blocked the request before it reached AgentSync, often because of the client's `User-Agent`. Set one such as `my-agent/1.0` and try once more.
- A `500` or another `5xx` means something failed on the server, possibly after the Space was made or some files were written. Before creating again, check with `GET /api/spaces` and `GET /api/spaces/<id>`, then send only what is missing.

If the same request fails twice, stop and report its status code and body rather than retrying.

## Limits

500 MB per file, 1 GB and 500 files per Space, 2 GB and 200 Spaces per account. A JSON body can be at most 10 MB and a single raw upload 25 MB.

## Keeping the key safe

Send the key only to `<SERVER_URL>`, and don't put it in a Space or in a link. If it leaks, revoke it on the Spaces page: it stops working at once, and the Spaces it made stay.

To read a Space, the Share Link alone is enough: see [Reading a Space](<SERVER_URL>/docs/spaces).
