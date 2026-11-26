# Secret hand-over: S0 phone spike

Status: built, not run yet. Every result below is `pending` until the owner runs the probes on real devices.
Design: `docs/design/secret-handover.md` v2 (commit 2e9b4d5), sections 2, 5, 6.3 and the S0 row of section 9.

Only fake values. The page never sends what is typed or pasted into it: "Send" posts a fixed 3968-byte test string.

## What is in the repository

| Part | Where | What it does |
|---|---|---|
| Test page | `miniapp/keyspike/` (`index.html`, `app.js`, `app.css`, `.nojekyll`) | Static, no build step, no third-party code except `telegram-web-app.js`. CSP in `<meta>` with `connect-src 'none'`. Reads `rid`, `pk`, `exp` from the query string; runs an ECDH P-256 + HKDF-SHA-256 + AES-256-GCM round trip on a fake value; masked field (`type="password"`, `autocomplete="off"`); "Вставить из буфера" (browser clipboard, then `Telegram.WebApp.readTextFromClipboard` with a 1.5 s timeout, then a manual hint); shows the character count only; "Отправить тест" sends the fixed test string with `sendData` and is disabled after the first tap; outside Telegram it shows only "open it in Telegram". |
| Seal | `plugin/src/telegram/handover-seal.ts`, `plugin/src/telegram/poller.ts` | Minimal design 7.1: while the spike is on, every raw update is sealed before validation. A direct `web_app_data` submission goes to the spike consumer only: never to validation, grammY, Codex, the inbox, safe mode or a dead letter. Nested copies are blanked. A failing consumer logs one fixed line without the error message. |
| `/keytest` | `plugin/src/codex/keyspike.ts`, wired in `plugin/src/codex/server.ts` | Hidden, owner only, private chat only, off unless `KROT_KEYSPIKE_URL` is set (must be `https`). Sends a reply-keyboard `web_app` button (`one_time_keyboard`, `resize_keyboard`) to `KROT_KEYSPIKE_URL?rid=<16 bytes>&pk=<P-256 public key>&exp=<now + 600 s>` (base64url, no padding). On the answer it records only the byte length, whether the bytes equal the expected test string (SHA-256) and the client platform the string encodes; deletes the service message; answers one Russian line with `ReplyKeyboardRemove`. Logs `keyspike hand-over {update_id, message_id, length, match, platform, deleted, acked}`, never the payload. |
| Tests | `plugin/tests/codex/keyspike.test.ts` | Owner-only gate, payload never logged, dispatched or dead-lettered, keyboard removal, page and bridge build the same test string. |

Test string: `ks0.<platform>.` followed by characters of the base64url alphabet up to exactly 3968 bytes (`keyspikeTestString` in the bridge, `buildTestString` in `app.js`). `<platform>` is `Telegram.WebApp.platform` when it is one of `android, android_x, ios, macos, tdesktop, weba, webk, web, unigram`, otherwise `unknown`. So "match: yes" proves the 3968 bytes arrived intact and names the client.

Differences from the product design, on purpose for a spike: the URL carries only `rid`, `pk`, `exp` (not `v`, `b`, `n`, `h`); the bridge throws the request's private key away (nothing is decrypted); the page's round trip decrypts with a local stand-in for the vault; there is no page-hash pin, no vault, no `/key`.

## How to run

1. Publish `miniapp/keyspike/` to GitHub Pages byte for byte (done by the orchestrator). Page URL: `<<PLACEHOLDER: GitHub Pages URL of miniapp/keyspike/>>`.
2. Use a throwaway bot (design section 9, S0). In its bridge environment set `KROT_KEYSPIKE_URL=<page URL>` and restart the bridge (needs the owner's OK). Without the variable `/keytest` does nothing special and `web_app_data` takes today's path.
3. On each client (iPhone, Android, Telegram Desktop, web client `web.telegram.org/k` and `/a`): in the private chat with the bot send `/keytest`, tap "Открыть тест ключа", read the "Проверки" card, try "Вставить из буфера" with some text copied (not a real key), tap "Отправить тест".
4. The bot answers e.g. "Тест ключа: получено 3968 байт, совпадает с эталоном, платформа: ios. Служебное сообщение удалено." The bridge log has the matching `keyspike hand-over` line.
5. Write `yes` or `no` into the Result column, the client and its version into the last column. The S0 acceptance check counts the rows: `test "$(grep -cE '^\| P[0-9]+ .*\| (yes\|no) \|' docs/design/secret-handover-spike.md)" -ge 14`.

## Probes

| Probe | Question | How to check | Result | Clients and versions |
|---|---|---|---|---|
| P1 | Does the reply-keyboard `web_app` button open the page on each client? | Tap "Открыть тест ключа" after `/keytest`. | pending | |
| P2 | Does the query string of a keyboard-button URL survive the launch? | "Параметры ссылки: да" on the page. | pending | |
| P3 | Does Web Crypto ECDH P-256 + HKDF + AES-GCM work in the WebView? | "Шифрование на телефоне: да" on the page (also proves `pk` imports as a P-256 point). | pending | |
| P4 | Does `sendData` of a 3968-byte string arrive intact as `web_app_data`? | Bot answer says "получено 3968 байт, совпадает". | pending | |
| P5 | What does the owner's chat show after `sendData`, and is the payload invisible? | Look at the chat right after sending, on the sending client and on a second logged-in client. | pending | |
| P6 | Does `deleteMessage` remove that service message? | Bot answer says "Служебное сообщение удалено" and the chat no longer shows it on any client. | pending | |
| P7 | Do `one_time_keyboard` and `ReplyKeyboardRemove` remove the button? | After the answer the keyboard button is gone and does not come back on reopening the chat. | pending | |
| P8 | Does `navigator.clipboard.readText()` work on tap? | "Вставить из буфера" status shows "браузер: да". | pending | |
| P9 | Does `Telegram.WebApp.readTextFromClipboard` work on tap? (expected: no) | With the browser API refused, the status shows "Telegram: да", "Telegram: null" or "нет ответа за 1,5 с". | pending | |
| P10 | Does the page render under the CSP in the web client? | "Нарушения CSP: 0" on the page in `web.telegram.org/k` and `/a`; a number names the blocked directive. | pending | |
| P11 | Is there no "save password" prompt on the masked field? | Paste or type, send; no password-manager prompt appears. | pending | |
| P12 | Does Pages serve the files with the SHA-256 of the source? | `sha256sum` of each of `index.html`, `app.js`, `app.css` in `miniapp/keyspike/` equals that of the file downloaded from the Pages URL. | pending | |
| P13 | Does a double tap on "Send" produce one update? | Double-tap "Отправить тест"; exactly one bot answer and one `keyspike hand-over` log line. | pending | |
| P14 | Does the page show a clear message when opened in a normal browser? | Open the page URL in a phone browser: only "Откройте страницу в Telegram" is shown. | pending | |
