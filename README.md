# dsh-vidi

English | [中文](README.zh-CN.md)

A video tool for DeepSeek Harness: watch live streams, videos and podcasts with subtitles in any language, and let DeepSeek take frames, cut clips, download and summarise for you.

## What it does

- **Opens anything**: YouTube, Bilibili and other sites yt-dlp supports, Xiaoyuzhou podcast episodes, m3u8 / rtmp / srt streams, local files (drop them in), or a stream pushed from OBS.
- **Subtitles start by themselves** when a video opens; pause and resume any time. One or two languages (a main line and a second line); the site's own subtitles can be shown too, or used as a reference.
- **Two paces**: real-time shows lines as they are heard; polished arrives a little later with misheard words fixed from context. In the subtitle list, polished lines carry a small tick; lines not polished yet are lighter.
- **The subtitle model looks at the video**: polishing uses the page's title, description and comments, and — when the chosen model reads images — a frame of that stretch. It also keeps a glossary of names and terms for the video.
- **Chat with DeepSeek beside the video**: grab this moment, cut this part, summarise, download the original — all in one conversation, with files saved in the video's folder.
- **Restream**: push the video with its subtitles drawn into the picture to Bilibili, Douyin, Kuaishou, WeChat Channels, Douyu, Huya, YouTube, Twitch or any RTMP/SRT address — several at once; each platform connects and reconnects on its own.
- **Voiceover**: the subtitles spoken over the picture in another language — English in, Chinese out, or the other way round — with a voice from OpenAI, SiliconFlow, Gemini or ElevenLabs, or one made from a recording (your own voice read into the microphone, an audio file, or someone talking in the video). The original sound is lowered under it or turned off; restreams and clips carry it too.
- **Record live streams to keep**: a live stream is recorded while you watch and saved as one MP4 when it ends. If the stream drops (the streamer's connection, the network, an expired stream address), Vidi fetches it again and records on into the same file; it waits up to 15 minutes (3 once Bilibili says the room is off air), and you can press Stop any time.
- **Bilibili danmaku**: in a Bilibili live room the danmaku and Super Chats are recorded alongside, with your browser's Bilibili login when there is one. They stay apart from the video — `danmaku.ass` for players, `danmaku.xml` in Bilibili's own format — and when downloading the recording you can have them drawn into the picture as a new copy.
- **Download and export**: the original or a video with subtitle tracks, just the sound (M4A), SRT / VTT subtitles, transcripts by line or paragraph.
- English and Chinese interface; works on phones.

## Install

In DSH, open **Plugins → Install third-party plugin** and enter `dsh-vidi`. A **Vidi video** button appears in the sidebar (the video page takes the main area like a chat, and the sidebar opens and closes as usual); pasting a video link in a chat also offers to open it.

Needs DSH 0.2.2 or later.

### Dependencies

| Tool | For | Install (macOS) |
|---|---|---|
| ffmpeg | playing, recording, frames, clips | `brew install ffmpeg` |
| yt-dlp | site videos | `brew install yt-dlp` |

Transcription is online: it needs a key for one speech service (OpenAI, Google Gemini, …), usually the one already set up on DSH's Models page.

## Two models

Set separately under the gear:

- **Transcription**: speech to text, online. OpenAI by default (Google Gemini when there is no OpenAI key); or Groq, SiliconFlow, Zhipu GLM and others. Gemini also offers a large model (gemini-4-carbon, "Google · large model") for noisy rooms, such as a talk recorded from the audience: dearer, but it keeps to the speaker on stage, leaves out people talking near the phone and marks what it cannot make out instead of guessing.

A file opened from this computer is transcribed as fast as the service answers (the file is read directly, several pieces at once; a 26-minute recording takes about 3 minutes); it does not start playing by itself.
- **Subtitle model**: polishing, translation, glossary. DeepSeek by default; the list shows every model configured in DSH and marks the ones that read images.

Online transcription uses the model providers you have set up in DSH (Models page) — OpenAI, Google, Groq, SiliconFlow, Zhipu GLM: their key and address work as they are, whatever the key is called. A service DSH doesn't have yet can get a key right on the video page; it is checked, then saved in DSH.

## Three-way proofreading

After transcribing, the **Proofread** tab (next to Subtitles and Terms) checks the lines against the sound and photos from the event (slides, name cards): choose pictures or give a folder, then **Proofread**. It runs about 90 s at a time: each stretch goes to Gemini (gemini-4-carbon by default; setting `proofreadModel`) with its own sound, the pictures closest to it and its lines. Names, terms and numbers are spelled as on the pictures, misheard words fixed from the sound. Every change is listed (before → after, why) with a way back, and can be downloaded as Markdown (`proofread.md` in the video's folder). In the chat: tool `live_proofread`. Needs a Google key.

**From a reference text**: when the recording is too noisy but a stenographer's or official transcript exists, paste or import it (.txt/.md) in the Proofread tab under "From a reference text". That text is the base, checked against the recording and the pictures: homophones and names fixed, words and whole sentences it missed put back, unclear parts left as written, nothing guessed. The result is a timed transcript with a change list (from → to, basis, confidence); it can replace the subtitles (and be put back) or be downloaded with or without timestamps. On the 26-minute MiniMax talk it took about 11 minutes. Chat tool: `live_reference_proofread`.

Markdown and text transcripts can be downloaded with or without timestamps.

## Restreaming

In the player, open **Restream**, add a platform (paste the server address and stream key from the platform's own streaming tool — e.g. Bilibili 直播姬, Douyin 直播伴侣, WeChat Channels Assistant), tick the ones to use and start. It starts from where you are watching, with the subtitles you see; for a live stream that is a few seconds behind live, so the lines are ready. Stream keys stay on this computer.

## Streaming from OBS

Open the video page: the empty page shows the server address and stream key. In OBS choose the "Custom" service and paste them. Default ports: RTMP 1935, SRT 9000 (changeable in the plugin settings).

## Where things are saved

Recordings, subtitles, frames and clips live in `~/.dsh/live/jobs/<id>/` (changeable in the plugin settings).

## Known limits

- Xiaoyuzhou video episodes only offer a one-minute preview on the web (the full video needs the app and a login), so they play as the full audio with the cover.
- Site videos that need a login use a browser's saved login (Settings → Site login).

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md): use, change and share it freely for anything except commercial purposes. No copyleft: your own changes can stay under whatever terms you like, as long as the use is noncommercial.
