/*
  =====================================================================
  Lighrus Room Node — ESP8266 firmware  (one board = one room)
  =====================================================================
  The Lighrus web app writes each room's state to Firebase Realtime DB:

      /lighrus/nodes/<ROOM KEY>/cfg     <- written by the app (what to show)
      /lighrus/nodes/<ROOM KEY>/status  <- written by this board (I'm alive / done)

  This board keeps ONE live HTTPS stream open on ".../cfg.json"
  (Server-Sent Events). When you tap a light in the app, Firebase pushes
  the change down the stream within ~100 ms, the board drives its pins,
  then writes back "ack = rev" so the app can show "Online".

  No Firebase login is needed on the board: the long random Room key in
  config.h is the secret that lets it read its own room only.

  Board:     NodeMCU / Wemos D1 mini (ESP8266), core 3.1.x
  Library:   ArduinoJson 7.x
  Files:     Lighrus_Node.ino + config.h (download it from the app)

  Pin syntax (set in the app's device editor):
    D5          one pin                       led / relay / plug -> on/off
    D1!         "!" = active-low (relays)     lamp / fan          -> PWM dimmer
    D5,D6,D7    red, green, blue              strip / rgb (1 pin = dimmer only)
    14          plain GPIO number
  =====================================================================
*/
#include <ESP8266WiFi.h>
#include <WiFiClientSecure.h>
#include <ESP8266HTTPClient.h>
#include <ArduinoJson.h>
#include "config.h"

#define FW_VERSION "1.0.0"

static const uint32_t HEARTBEAT_MS   = 30000;  // "I'm alive" every 30 s
static const uint32_t STREAM_IDLE_MS = 75000;  // Firebase sends keep-alive every ~30 s
static const uint32_t ACK_DELAY_MS   = 250;    // group fast slider moves into one ack
static const uint16_t FADE_MS        = 300;    // smooth dimming time 0 -> 100 %
static const int      PWM_MAX        = 1023;
static const uint8_t  MAX_GPIO       = 17;
static const uint8_t  STATUS_LED     = 2;      // on-board blue LED (active-low)

const String nodePath = String("/lighrus/nodes/") + NODE_TOKEN;
String dbHost = DB_HOST;

BearSSL::WiFiClientSecure streamClient, writeClient;
BearSSL::Session streamSession, writeSession;
bool dualSocket = false;   // true if the server lets us use small TLS buffers (MFLN)
bool probed = false;

/* ---------- stream state ---------- */
enum StreamState { S_IDLE, S_HEADERS, S_EVENTS };
StreamState sstate = S_IDLE;
uint32_t nextConnectAt = 0, backoffMs = 1000, lastRxAt = 0;
String line, evName, evData, redirectHost;
int httpCode = 0;
bool chunked = false;
enum ChunkState { CH_SIZE, CH_DATA, CH_END };
ChunkState chState = CH_SIZE;
String chSizeLine;
uint32_t chRemain = 0;

/* ---------- room state ---------- */
String cfgJson = "null";
long long cfgRev = 0, ackedRev = -1;
bool cfgSeen = false, ackDue = false;
uint32_t ackAt = 0, lastBeat = 0;

struct Channel { bool used, inv, pwm; float cur; int target; };
Channel ch[MAX_GPIO];
uint32_t lastFade = 0;

/* =====================================================================
   PINS
   ===================================================================== */
int pinFromToken(String t) {
  t.trim();
  t.toUpperCase();
  if (t.startsWith("GPIO")) t = t.substring(4);
  static const char* names[] = {"D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "RX", "TX"};
  static const uint8_t gpio[] = {16, 5, 4, 0, 2, 14, 12, 13, 15, 3, 1};
  for (uint8_t i = 0; i < 11; i++) if (t == names[i]) return gpio[i];
  if (t.length() >= 1 && t.length() <= 2 && isDigit(t[0]) && (t.length() == 1 || isDigit(t[1]))) {
    int g = t.toInt();
    if (g <= 16 && !(g >= 6 && g <= 11)) return g;   // 6..11 are the flash chip
  }
  return -1;
}

// "D5,D6,D7" -> {14,12,13}; returns how many pins, 0 on error.
uint8_t parsePins(const char* spec, int out[3], bool& inv) {
  inv = false;
  String s(spec);
  uint8_t n = 0;
  int start = 0;
  while (start <= (int)s.length() && n < 3) {
    int comma = s.indexOf(',', start);
    if (comma < 0) comma = s.length();
    String tok = s.substring(start, comma);
    tok.trim();
    if (tok.endsWith("!")) { inv = true; tok.remove(tok.length() - 1); }
    if (tok.length()) {
      int g = pinFromToken(tok);
      if (g < 0) return 0;
      out[n++] = g;
    }
    start = comma + 1;
  }
  return n;
}

void writeRaw(uint8_t g, bool inv, bool pwm, int level) {
  if (pwm) analogWrite(g, inv ? PWM_MAX - level : level);
  else digitalWrite(g, ((level > 0) != inv) ? HIGH : LOW);
}

void setChannel(int g, bool inv, bool pwm, int level) {
  Channel& c = ch[g];
  if (!c.used) {
    pinMode(g, OUTPUT);
    c.used = true; c.cur = 0;
    writeRaw(g, inv, pwm, 0);
  }
  if (c.pwm && !pwm) analogWrite(g, 0);
  c.inv = inv; c.pwm = pwm; c.target = constrain(level, 0, PWM_MAX);
  if (!pwm) { c.cur = c.target; writeRaw(g, inv, false, c.target); }
}

int gammaLevel(float x) { return (int)(powf(constrain(x, 0.0f, 1.0f), 2.2f) * PWM_MAX + 0.5f); }

// Non-blocking fades: every ~10 ms move each PWM pin a little toward its target.
void serviceFades() {
  uint32_t now = millis();
  if (now - lastFade < 10) return;
  float step = PWM_MAX * (float)(now - lastFade) / FADE_MS;
  lastFade = now;
  for (uint8_t g = 0; g < MAX_GPIO; g++) {
    Channel& c = ch[g];
    if (!c.used || !c.pwm || c.cur == c.target) continue;
    c.cur = c.cur < c.target ? min((float)c.target, c.cur + step) : max((float)c.target, c.cur - step);
    writeRaw(g, c.inv, true, (int)(c.cur + 0.5f));
  }
}

/* =====================================================================
   APPLY ROOM STATE  (cfgJson -> pins)
   ===================================================================== */
void applyConfig() {
  JsonDocument doc;
  if (deserializeJson(doc, cfgJson)) { Serial.println(F("! Could not read room state")); return; }

  for (uint8_t g = 0; g < MAX_GPIO; g++) if (ch[g].used) ch[g].target = 0;   // removed devices -> off

  uint8_t count = 0;
  for (JsonPair kv : doc["devices"].as<JsonObject>()) {
    JsonObject d = kv.value().as<JsonObject>();
    String type = d["t"] | "led";
    const char* pins = d["p"] | "";
    const char* color = d["c"] | "#ffffff";
    bool on = d["on"] | false;
    int b = constrain((int)(d["b"] | 100), 0, 100);
    float lvl = on ? b / 100.0f : 0.0f;

    int p[3]; bool inv;
    uint8_t n = parsePins(pins, p, inv);
    if (!n) {
      Serial.printf("! %s: %s\n", (const char*)(d["n"] | "device"), pins[0] ? "unknown pin, skipped" : "no pin set");
      continue;
    }
    count++;
    if ((type == "strip" || type == "rgb") && n == 3) {
      long rgb = strtol(color + (color[0] == '#' ? 1 : 0), nullptr, 16);
      for (uint8_t i = 0; i < 3; i++) setChannel(p[i], inv, true, gammaLevel(((rgb >> (16 - 8 * i)) & 0xFF) / 255.0f * lvl));
    } else if (type == "lamp" || type == "strip" || type == "rgb") {
      setChannel(p[0], inv, true, gammaLevel(lvl));
    } else if (type == "fan") {
      setChannel(p[0], inv, true, (int)(lvl * PWM_MAX));
    } else {
      setChannel(p[0], inv, false, on ? PWM_MAX : 0);   // led, relay, plug
    }
  }

  for (uint8_t g = 0; g < MAX_GPIO; g++) {
    Channel& c = ch[g];
    if (c.used && !c.pwm && c.cur != c.target) { c.cur = c.target; writeRaw(g, c.inv, false, c.target); }
  }

  long long rev = doc["rev"].as<long long>();
  Serial.printf("> %s: %u device(s) updated (rev %lld)\n", (const char*)(doc["room"] | ROOM_NAME), count, rev);
  if (rev != ackedRev) { cfgRev = rev; ackDue = true; ackAt = millis() + ACK_DELAY_MS; }
}

// Firebase sends {"path":"/devices/x/on","data":true}. Merge it into cfgJson.
void applyEvent(bool patch, const String& payload) {
  JsonDocument ev;
  if (deserializeJson(ev, payload)) { Serial.println(F("! Bad event")); return; }
  String path = ev["path"] | "/";
  JsonVariantConst data = ev["data"];

  JsonDocument doc;
  deserializeJson(doc, cfgJson);

  String seg[8]; uint8_t n = 0;
  int i = 0;
  while (i < (int)path.length() && n < 8) {
    int j = path.indexOf('/', i);
    if (j < 0) j = path.length();
    if (j > i) seg[n++] = path.substring(i, j);
    i = j + 1;
  }

  if (!patch && n == 0) {
    doc.set(data);
  } else {
    if (!doc.is<JsonObject>()) doc.to<JsonObject>();
    JsonObject cur = doc.as<JsonObject>();
    uint8_t walk = patch ? n : n - 1;
    for (uint8_t k = 0; k < walk; k++) {
      JsonObject next = cur[seg[k]].as<JsonObject>();
      if (next.isNull()) next = cur[seg[k]].to<JsonObject>();
      cur = next;
    }
    if (patch) {
      for (JsonPairConst kv : data.as<JsonObjectConst>()) {
        if (kv.value().isNull()) cur.remove(kv.key().c_str());
        else cur[kv.key().c_str()] = kv.value();
      }
    } else if (data.isNull()) {
      cur.remove(seg[n - 1]);
    } else {
      cur[seg[n - 1]] = data;
    }
  }
  cfgJson = "";
  serializeJson(doc, cfgJson);
  applyConfig();
}

/* =====================================================================
   STATUS  (board -> Firebase)
   ===================================================================== */
bool sendStatus() {
  if (WiFi.status() != WL_CONNECTED) return false;
  if (!dualSocket && sstate != S_IDLE) {   // single-socket mode: pause the stream, it resumes right after
    streamClient.stop();
    sstate = S_IDLE;
    nextConnectAt = millis();
  }
  JsonDocument st;
  st["online"] = true;
  st["seen"][".sv"] = "timestamp";
  st["ack"] = cfgRev;
  st["ip"] = WiFi.localIP().toString();
  st["rssi"] = WiFi.RSSI();
  st["fw"] = FW_VERSION;
  st["heap"] = ESP.getFreeHeap();
  st["up"] = millis() / 1000;
  st["room"] = ROOM_NAME;
  String body;
  serializeJson(st, body);

  HTTPClient http;
  http.setReuse(dualSocket);
  http.setTimeout(8000);
  int code = -1;
  if (http.begin(writeClient, "https://" + dbHost + nodePath + "/status.json")) {
    http.addHeader("Content-Type", "application/json");
    code = http.sendRequest("PATCH", body);
    http.end();
  }
  if (!dualSocket) writeClient.stop();
  if (code == 200) Serial.printf("< status sent (ack %lld, heap %u)\n", cfgRev, ESP.getFreeHeap());
  else Serial.printf("! status write failed (%d)%s\n", code, code == 401 ? " - open the app once so it creates this room" : "");
  return code == 200;
}

/* =====================================================================
   STREAM  (Firebase -> board, Server-Sent Events)
   ===================================================================== */
void scheduleReconnect(uint32_t ms = 0) {
  nextConnectAt = millis() + (ms ? ms : backoffMs);
  if (!ms) backoffMs = min<uint32_t>(backoffMs * 2, 60000);
}

bool streamConnect() {
  streamClient.stop();
  Serial.printf("~ Connecting to %s ...\n", dbHost.c_str());
  if (!streamClient.connect(dbHost.c_str(), 443)) {
    char err[96];
    streamClient.getLastSSLError(err, sizeof(err));
    Serial.printf("! TLS connect failed: %s\n", err);
    return false;
  }
  streamClient.printf("GET %s/cfg.json HTTP/1.1\r\nHost: %s\r\nAccept: text/event-stream\r\nCache-Control: no-cache\r\n"
                      "Connection: keep-alive\r\nUser-Agent: Lighrus-Node/" FW_VERSION "\r\n\r\n",
                      nodePath.c_str(), dbHost.c_str());
  sstate = S_HEADERS; httpCode = 0; chunked = false; chState = CH_SIZE; chSizeLine = "";
  redirectHost = ""; line = ""; evName = ""; evData = "";
  lastRxAt = millis();
  return true;
}

void dispatchEvent() {
  if (evName == "put" || evName == "patch") {
    applyEvent(evName == "patch", evData);
    cfgSeen = true;
  } else if (evName == "cancel") {
    Serial.println(F("! Firebase refused this Room key (rules). Retrying in 30 s"));
    streamClient.stop(); sstate = S_IDLE; scheduleReconnect(30000);
  } else if (evName == "auth_revoked") {
    streamClient.stop(); sstate = S_IDLE; scheduleReconnect(1000);
  }
}

void handleLine(const String& l) {
  if (sstate == S_HEADERS) {
    if (!httpCode) {
      int sp = l.indexOf(' ');
      httpCode = sp > 0 ? l.substring(sp + 1).toInt() : -1;
      return;
    }
    if (l.length()) {
      String h = l; h.toLowerCase();
      if (h.startsWith("location:")) {
        String u = l.substring(9); u.trim();
        int s = u.indexOf("://"); if (s >= 0) u = u.substring(s + 3);
        int sl = u.indexOf('/');
        redirectHost = sl > 0 ? u.substring(0, sl) : u;
      } else if (h.startsWith("transfer-encoding:") && h.indexOf("chunked") > 0) {
        chunked = true;
      }
      return;
    }
    if (httpCode == 200) {
      Serial.printf("+ Listening to room \"%s\"\n", ROOM_NAME);
      sstate = S_EVENTS; backoffMs = 1000;
      return;
    }
    if ((httpCode == 307 || httpCode == 302) && redirectHost.length()) {
      Serial.printf("~ Redirected to %s\n", redirectHost.c_str());
      dbHost = redirectHost;
      streamClient.stop(); sstate = S_IDLE; scheduleReconnect(10);
      return;
    }
    Serial.printf("! HTTP %d - check NODE_TOKEN and the database rules\n", httpCode);
    streamClient.stop(); sstate = S_IDLE; scheduleReconnect();
    return;
  }
  if (l.startsWith("event:")) { evName = l.substring(6); evName.trim(); }
  else if (l.startsWith("data:")) { evData = l.substring(5); evData.trim(); }
  else if (!l.length() && evName.length()) { dispatchEvent(); evName = ""; evData = ""; }
}

void feed(char c) {
  if (c == '\r') return;
  if (c != '\n') {
    if (line.length() < 16000) line += c;
    return;
  }
  handleLine(line);
  line = "";
}

void serviceStream() {
  if (WiFi.status() != WL_CONNECTED) {
    if (sstate != S_IDLE) { streamClient.stop(); sstate = S_IDLE; }
    return;
  }
  if (sstate == S_IDLE) {
    if ((int32_t)(millis() - nextConnectAt) < 0) return;
    if (!streamConnect()) scheduleReconnect();
    return;
  }
  if (!streamClient.connected() && !streamClient.available()) {
    Serial.println(F("! Stream closed, reconnecting"));
    sstate = S_IDLE; scheduleReconnect();
    return;
  }
  if (millis() - lastRxAt > STREAM_IDLE_MS) {
    Serial.println(F("! Stream silent, reconnecting"));
    streamClient.stop(); sstate = S_IDLE; scheduleReconnect(500);
    return;
  }
  int budget = 4096;
  while (streamClient.available() && budget-- > 0 && sstate != S_IDLE) {
    char c = streamClient.read();
    lastRxAt = millis();
    if (sstate == S_EVENTS && chunked) {
      if (chState == CH_SIZE) {
        if (c == '\n') {
          chRemain = strtoul(chSizeLine.c_str(), nullptr, 16);
          chSizeLine = "";
          if (chRemain) chState = CH_DATA;
          else { streamClient.stop(); sstate = S_IDLE; scheduleReconnect(500); }
        } else if (c != '\r' && chSizeLine.length() < 16) chSizeLine += c;
        continue;
      }
      if (chState == CH_END) { if (c == '\n') chState = CH_SIZE; continue; }
      if (--chRemain == 0) chState = CH_END;
    }
    feed(c);
  }
}

/* =====================================================================
   STATUS LED  (only if GPIO2 is not used by a device)
   fast blink = Wi-Fi   slow blink = Firebase   tiny blip = online
   ===================================================================== */
void serviceStatusLed() {
  if (ch[STATUS_LED].used) return;
  uint32_t t = millis();
  bool lit;
  if (WiFi.status() != WL_CONNECTED) lit = (t / 150) % 2;
  else if (sstate != S_EVENTS && dualSocket) lit = (t / 600) % 2;
  else if (!cfgSeen) lit = (t / 600) % 2;
  else lit = (t % 3000) < 40;
  digitalWrite(STATUS_LED, lit ? LOW : HIGH);
}

/* =====================================================================
   SETUP / LOOP
   ===================================================================== */
void setup() {
  Serial.begin(115200);
  delay(50);
  Serial.printf("\n\nLighrus Node %s  -  room \"%s\"  -  key ...%s\n", FW_VERSION, ROOM_NAME, nodePath.substring(nodePath.length() - 4).c_str());
  if (String(NODE_TOKEN).startsWith("PASTE")) Serial.println(F("! config.h still has the template key - download yours from the app"));

  analogWriteRange(PWM_MAX);
  analogWriteFreq(1000);
  pinMode(STATUS_LED, OUTPUT);
  digitalWrite(STATUS_LED, HIGH);

  WiFi.mode(WIFI_STA);
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);
  String host = "lighrus-" + String(ROOM_NAME);
  host.toLowerCase(); host.replace(" ", "-");
  WiFi.hostname(host.substring(0, 31));
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  // TLS without certificate pinning (see the report: "Security").
  streamClient.setInsecure();
  writeClient.setInsecure();
  streamClient.setSession(&streamSession);
  writeClient.setSession(&writeSession);
  streamClient.setTimeout(8000);
  writeClient.setTimeout(8000);
}

void loop() {
  static bool wasConnected = false;
  bool up = WiFi.status() == WL_CONNECTED;
  if (up && !wasConnected) {
    Serial.printf("+ Wi-Fi OK  %s  (%d dBm)\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
    if (!probed) {
      probed = true;
      dualSocket = streamClient.probeMaxFragmentLength(dbHost.c_str(), 443, 1024);
      if (dualSocket) {
        streamClient.setBufferSizes(1024, 1024);
        writeClient.setBufferSizes(1024, 1024);
      }
      Serial.printf("~ TLS mode: %s  (free heap %u)\n", dualSocket ? "two sockets, small buffers" : "one socket at a time", ESP.getFreeHeap());
    }
    nextConnectAt = millis(); backoffMs = 1000;
  }
  if (!up && wasConnected) Serial.println(F("! Wi-Fi lost"));
  wasConnected = up;

  serviceStream();
  serviceFades();
  serviceStatusLed();

  if (up && cfgSeen) {
    uint32_t now = millis();
    if (ackDue && (int32_t)(now - ackAt) >= 0) {
      if (sendStatus()) { ackedRev = cfgRev; ackDue = false; lastBeat = now; }
      else ackAt = now + 3000;
    } else if (now - lastBeat > HEARTBEAT_MS) {
      sendStatus();
      lastBeat = now;
    }
  }
  yield();
}
