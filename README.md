# Study room

Watch a YouTube lecture in sync with friends, talk on webcam, and share screens while everyone codes in their own VS Code.

- `public/` is the website. `src/worker.js` is the room server: one Cloudflare Durable Object per room.
- Webcams, voice and screens go directly between browsers, never through the server.

| | |
|---|---|
| Try it locally | `npm install`, then `npm run dev` |
| Test the server | `npm test` |
| Test two people in Chrome | `npm run test:browser`, or add `-- https://the-live-address` |
| Publish | `npm run deploy` |

## Known limits

- Six people per room.
- No relay server yet, so calls can fail between some strict networks, such as certain mobile carriers.
- Anyone with an invite link can join that room.
