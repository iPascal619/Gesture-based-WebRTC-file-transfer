# Toss

Send photos, videos, documents, any other file, and notes between your phones and computers.
On a phone, swipe a card up or flick your wrist to send it. Files travel peer-to-peer over
WebRTC and are never uploaded to a server.

## Run it

```bash
npm install
npm start
```

One computer on the network runs the server. It relays the short handshake that lets devices
find each other, and nothing else. Every device, including the computer itself, then joins a room:

1. On the computer running the server, open **http://localhost:3000**. It shows a QR code and a
   4-character room code.
2. On any other device on the **same Wi‑Fi**, scan the QR code or open the link from
   **Copy Link**. Another device that's already in the room can show the QR code too (the
   QR button on a phone, **Add Device…** on a computer). You can also open the server's address
   and type the code into **Enter a Code** / **Join with Code…**.
3. The first time, the browser warns that the connection isn't private. That's the server's own
   self-signed certificate, so accept it (iPhone: *Show Details → visit this website*; Android:
   *Advanced → Proceed*).

Any number of devices can be in a room, and any device can send to any other: phone to phone,
phone to computer, or computer to phone. Pick a device, or **All Devices**, under **To**.

Devices start out named by type ("iPhone", "Windows PC"). To tell two of the same kind apart,
rename one: on a phone, tap **Rename** on the *Add a Device* card; on a computer, click this
device in the sidebar. The name is saved on that device, and the room sees the change straight away.

- **Phone**: tap **Files** (or **Note**), then swipe the card up or flick the phone. Received
  items are under **Received**. Tap one to preview it, then save, copy, open or share it.
- **Computer**: click **Send Files…**, drop files anywhere on the window, or paste files or text.
  Received items appear in a grid. Space or Enter opens one, arrow keys move between them, D
  downloads, C copies, and Delete removes.

On Windows, allow Node through the firewall on **private networks** when asked. Otherwise other
devices can't reach the server.

## Put it online

Toss needs a server that stays running and holds WebSocket connections open, so it can't run on
serverless hosts like Vercel or Netlify. Use a host that runs a normal Node process instead, such
as [Railway](https://railway.com), [Render](https://render.com) or [Fly.io](https://fly.io).

On Railway:

1. **New Project → Deploy from GitHub repo**, and pick this repository. Railway detects Node and
   runs `npm ci`, then `npm start`.
2. In the service, open **Settings → Networking → Generate Domain** to get a public
   `*.up.railway.app` address.
3. Open that address on a computer and scan the QR code with your phone.

Set any of the variables under [Configuration](#configuration) in the service's **Variables** tab.

On a host, the server runs in *hosted mode*. It's detected automatically on Render, Railway, Fly.io
and Cloud Run, or you can set `HOSTED=1`. In hosted mode:

- the host provides HTTPS, so there is no certificate warning, and plain HTTP redirects to HTTPS
- QR codes and links use the site's own address
- only `PORT` is used

Free hosting plans may put the server to sleep when idle, so the first visit after a while takes
longer to load.

### Sending between different networks (TURN)

Devices on the same Wi‑Fi usually connect directly. Devices on different networks, such as a phone
on mobile data and a laptop at home, often can't. A TURN server relays the connection for them.
Files stay end-to-end encrypted, so the relay can't read them.

**Cloudflare** (1,000 GB a month free at the time of writing):

1. In the Cloudflare dashboard, go to **Realtime → TURN Server** and create a key.
2. Copy the key's ID and its API token. The token is only shown once.
3. Set `CF_TURN_KEY_ID` and `CF_TURN_KEY_TOKEN` on the server. It fetches credentials that last
   24 hours and refreshes them every 12 hours. The token never leaves the server.

**Any other provider:** paste its settings into `ICE_SERVERS`. Strict JSON works, and so does the
JavaScript snippet that providers show (`iceServers: [{ urls: "turn:…", username: "…", credential: "…" }]`).

The server's log says which ICE servers it's using. To check that TURN works, open the page with
`?relay=1` on one device, for example `https://your-app.up.railway.app/?relay=1`. Every connection
then goes through the relay, so if files still arrive, TURN is working.

## Layouts

Phones get an iOS-style page (`mobile.html`). Computers and tablets get a macOS-style page
(`desktop.html`). Both pages follow the device's light or dark setting. The server picks the
page by user agent. Add `?view=mobile` or `?view=desktop` to the URL to choose one yourself.

## How it works

```
  device A                       server.js                       device B
     │── hello {code, id} ──►  rooms by 4-char code  ◄── hello {code, id} ──│
     │◄──── SDP offer / answer / ICE, relayed by device id ───────────────►│
     │                                                                      │
     └════════════════════ RTCDataChannel "toss", direct ═══════════════════┘
```

- **Rooms** (`server.js`): every member is equal, so no device is the host. Each pair of devices
  opens its own peer connection, and the device with the smaller id makes the offer. Devices
  keep a stable id per tab, so a dropped WebSocket rejoins without breaking working links. A
  reloaded page returns to its room. An empty room is held for 5 minutes, and any former member
  can recreate it after a server restart.
- **Engine** (`public/core.js`): one `Session` class handles rooms, links and transfers for both
  layouts.
- **Transfer**: `{"t":"start",id,name,mime,size,note}`, then binary chunks (≤ 64 KB, sized from
  `pc.sctp.maxMessageSize`), then `{"t":"end",id}`. The receiver replies `{"t":"ack",id}`, which
  shows as *Delivered*. Sending pauses when `bufferedAmount` passes 4 MB and resumes below 1 MB.
  Files are read 1 MB at a time, so large videos don't have to fit in memory before sending. If
  the link drops mid-file, the file stays queued and is sent again from the start. A note is a
  `text/plain` file with `note: true`.
- **Previews** (`public/preview.js`): images, video, audio, PDFs and text files open inline from
  `URL.createObjectURL()` blobs. Any other type arrives intact and can be saved.
- **Swipe**: pointer events on the top card. Dragging up more than 110 px, or releasing faster
  than 0.55 px/ms upward, sends it.
- **Flick**: `devicemotion`. A spike in acceleration with gravity removed above **14 m/s²**
  sends the top card, with a 900 ms cooldown. On iOS, **Flick to Send** first shows *Tap to
  allow*. Tap it to grant motion access (`DeviceMotionEvent.requestPermission`). After that, the
  switch turns flick on and off.

Tune the gesture constants at the top of `public/mobile.js`.

### Why HTTPS?

Browsers only deliver motion-sensor events, and allow the clipboard and sharing, on secure pages.
The server creates a self-signed certificate for your LAN IP in `.cert/` and serves every device
on port 3443. The computer running the server uses `localhost`, which browsers already treat as
secure.

## Configuration

| Env var        | Default                               | Purpose                                              |
| -------------- | ------------------------------------- | ---------------------------------------------------- |
| `PORT`         | `3000`                                | HTTP port (`localhost` on the server's computer)     |
| `HTTPS_PORT`   | `3443`                                | HTTPS port (every other device)                      |
| `HOST_IP`      | auto-detected                         | LAN address to put in the QR code                    |
| `PUBLIC_URL`   | none                                  | Public HTTPS origin (e.g. a tunnel) for the QR code  |
| `HOSTED`       | auto-detected                         | Set to `1` to run behind a host's HTTPS proxy        |
| `ICE_SERVERS`  | `[{"urls":"stun:stun.l.google.com:19302"}]` | STUN/TURN servers (JSON or a provider's snippet) |
| `CF_TURN_KEY_ID`, `CF_TURN_KEY_TOKEN` | none                 | Cloudflare TURN key; overrides `ICE_SERVERS`      |

If the QR code shows the wrong address (VPNs and virtual adapters can confuse auto-detection),
set `HOST_IP`. Devices on different networks need a TURN server (see above).
