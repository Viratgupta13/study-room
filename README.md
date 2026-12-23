# Study room

Watch a YouTube lecture in sync with friends, talk on webcam, and share screens while everyone codes in a VS Code that runs inside the page.

**Live: https://study-room.viratgupta.workers.dev**

[![Watch the Study room video (52 seconds, with sound)](docs/video-cover.jpg)](https://cdn.jsdelivr.net/gh/Viratgupta13/study-room@main/docs/video.mp4)

*Click to watch: Study room in 52 seconds, with sound.*

![Two people at home watching the same lecture at the same second](public/preview.png)

## How it works

- `public/` is the website. `src/worker.js` is the room server: one Cloudflare Durable Object per room.
- Webcams, voice and screens go directly between browsers, never through the server.
- AI tutor (`src/tutor.js`, `public/tutor.js`): Google Gemini watches the YouTube lecture. It explains the last 3 minutes, answers questions, keeps a map of the whole lecture (made once per video, shared by everyone), writes quizzes, and puts coding exercises into VS Code and checks them. Needs a free Gemini API key as the secret `GEMINI_API_KEY`. Daily limits per person and for the whole site keep it inside the free plan.
- Checkpoints: a task at a moment of the lecture. The room server pauses the video there for everyone, at the same time, and goes on when all have pressed Done.
- `extension/` is the VS Code extension that shows a person's own VS Code in the room and runs their files. It is packed into `public/study-room.vsix` before every run and publish. `extension/laptop.js` explains how it is kept private.
- `public/code/` is for people who have not connected theirs. It puts VS Code (the open source web build, npm `vscode-web`) and Python (Pyodide) in the page. `scripts/assets.js` copies both into `public/` before every run and publish.

## Run it

| | |
|---|---|
| Try it locally | `npm install`, then `npm run dev` |
| Test the server | `npm test` |
| Test two people in Chrome | `npm run test:browser`, or add `-- https://the-live-address` |
| Same test on a slow, unreliable connection | `SLOW=1 npm run test:browser` |
| Test the laptop's VS Code connection | `npm run test:laptop` |
| Set the AI key (once) | `npx wrangler secret put GEMINI_API_KEY` |
| Publish | `npm run deploy` |

## Known limits

- Six people per room.
- The AI tutor only works for public YouTube videos. Its answers can be wrong.
- No relay server yet, so calls can fail between some strict networks, such as certain mobile carriers.
- Anyone with an invite link can join that room.
- The VS Code in the page is version 1.91. It has no extension store and no system terminal, and runs only Python. Everything else needs the laptop's VS Code.
- Opening a laptop folder needs Chrome or Edge. Files saved in the browser are lost if the site's data is cleared.
- Connecting the laptop's VS Code was only tested on a Mac with Chrome. Safari cannot do it.
- On a computer that several people are logged in to at once, another user could see the private address of a connected VS Code.
