# Lighrus · Smart Home Web App

A smart-home dashboard written in plain HTML, CSS and JavaScript (no build step). It uses **Firebase Authentication** and **Cloud Firestore**, so it runs without a server of your own.

Use it to control **LEDs, lamps, LED strips, RGB lights, relays, smart plugs and fans** across any number of **rooms**.

## Features
- **Auth**: sign in, create an account, reset your password, change your password and sign out.
- **Onboarding wizard** for new accounts: name your home, pick rooms (presets or custom), add devices to each room with a pin/channel, then review. A **Quick start template** fills in a typical home for you.
- **Dashboard**: a greeting based on the time of day, a smart tip, live stats, filters by room, search, and device cards with a power switch, brightness/speed slider and color swatches plus a custom color picker.
- **Rooms**: room cards showing which devices are on, a switch to toggle a whole room, and edit/delete.
- **Scenes**: All off, Night, Movie, Party, Focus, Wake up and All on. You can apply a scene to the whole home or to a single room.
- **Settings**: home and profile details, managing rooms and devices, re-running the wizard, theme (Light/Dark/System), account, hardware integration details, and JSON backup export/import and reset.
- **Responsive**: a sidebar on desktop and a floating bottom nav and bottom-sheet modals on mobile.
- **Real-time sync**: each change is written to Firestore immediately, and every open screen and connected controller receives it live.
- **Demo mode**: if Firebase isn't configured, the app keeps data in `localStorage`. Open two tabs to watch them sync.

## Firebase setup
1. Create a project at https://console.firebase.google.com
2. **Authentication → Sign-in method →** enable **Email/Password**.
3. **Firestore Database →** create a database, then paste the contents of `firestore.rules` into the **Rules** tab and publish.
4. **Project settings → Your apps → Web app**: copy the config into `js/firebase-config.js`.
5. If you host the app on a custom domain, add it under **Authentication → Settings → Authorized domains**.

## Run
- Open `index.html` directly, or
- host the folder on any static host (Firebase Hosting, GitHub Pages, Netlify), or
- run `npx serve .` locally.

## Data model
```
users/{uid}                    { displayName, homeName, onboarded }
users/{uid}/rooms/{roomId}     { name, icon, order }
users/{uid}/devices/{deviceId} { name, type, roomId, pin, on, brightness, color, order, updatedAt }
```
`type` is one of `led | lamp | strip | rgb | relay | plug | fan`.

## Connecting hardware — one ESP8266 per room
Every room has a secret 24-character **Room key**. The app mirrors each room to the Realtime Database at `lighrus/nodes/{roomKey}`; the ESP8266 for that room streams `cfg` and writes back `status` (online, Wi-Fi signal, ack). The full explanation, with diagrams, is in [docs/lighrus-communication-report.html](docs/lighrus-communication-report.html).

1. **Realtime Database → Rules**: paste `database.rules.json` and publish (also publish `firestore.rules`).
2. In the app (signed in, not `?demo`) open **Settings → Hardware → your room → Get config.h** and save it over `firmware/Lighrus_Node/config.h` (2.4 GHz Wi-Fi only).
3. Arduino IDE → Boards Manager URL `https://arduino.esp8266.com/stable/package_esp8266com_index.json` → install **esp8266 3.1.2**; Library Manager → **ArduinoJson 7**.
4. Board **NodeMCU 1.0 (ESP-12E)**, choose the COM port, then upload `firmware/Lighrus_Node/Lighrus_Node.ino`. Boards with a CH340 chip need the WCH **CH341SER** driver first.
5. The room's badge in the app turns **Online** within a few seconds.

Pins are written per device as `D5`, `D1!` (active-low relay) or `D5,D6,D7` (RGB).

## Structure
```
index.html            App shell (auth, wizard, app views)
css/styles.css        Design system, dark/light themes, responsive layout
js/firebase-config.js Your Firebase keys
js/icons.js           SVG icons + device/room catalog
js/store.js           Data layer (Firebase + Demo backends)
js/app.js             UI logic
firestore.rules       Security rules
```
