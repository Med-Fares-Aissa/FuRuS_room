/*
  ███ FuRuS Room — ESP8266 + Firebase Realtime Database controller ███

  Controls (from the web app, in real time):
    • Room light ........ relay (ON / OFF)
    • RGB strip ......... analog 12 V RGB strip through 3 logic-level MOSFETs
                          color, brightness, 7 effects, speed
    • Fixed LED ......... external single-color LED / strip, dimmable (PWM)
    • Built-in LED ...... the ESP8266 on-board LED (ON / OFF)

  Data flow (Firebase Realtime Database):
    /room/control   ← written by the website, streamed live to the ESP8266
    /room/state     → written by the ESP8266 after it applied a change (confirmation)
    /room/device    → heartbeat (online, last seen, IP, Wi-Fi signal)

  Board: NodeMCU 1.0 / Wemos D1 mini (ESP-12E/F)

  Library (Arduino IDE > Library Manager):
    • "Firebase Arduino Client Library for ESP8266 and ESP32" by Mobizt (Firebase_ESP_Client)

  Wiring (NodeMCU pin → part):
    D5 (GPIO14) → gate MOSFET RED     (220 Ω series, 10 kΩ gate→GND pull-down)
    D6 (GPIO12) → gate MOSFET GREEN
    D7 (GPIO13) → gate MOSFET BLUE
    D2 (GPIO4)  → gate MOSFET / transistor of the fixed LED
    D1 (GPIO5)  → relay module IN (room light)
    D4 (GPIO2)  → built-in LED (already on the board)
    12 V GND and ESP8266 GND must be connected together.
*/

#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <Firebase_ESP_Client.h>
#include <addons/TokenHelper.h>
#include "secrets.h"   // copy secrets.example.h → secrets.h and fill it in

// ───────────────────────────── Pins & hardware options ─────────────────────────────
const uint8_t PIN_RED     = D5;
const uint8_t PIN_GREEN   = D6;
const uint8_t PIN_BLUE    = D7;
const uint8_t PIN_FIXED   = D2;
const uint8_t PIN_RELAY   = D1;
const uint8_t PIN_BUILTIN = LED_BUILTIN;  // GPIO2, active LOW

const bool RELAY_ACTIVE_LOW   = true;   // most relay modules switch ON with LOW
const bool BUILTIN_ACTIVE_LOW = true;

const uint16_t PWM_RANGE = 1023;
const uint16_t PWM_FREQ  = 1000;        // Hz
const float    GAMMA     = 2.2f;        // perceptual brightness correction

const char *FW_VERSION = "2.0.0";

// ───────────────────────────── Firebase paths ─────────────────────────────
const char *PATH_CONTROL = "/room/control";
const char *PATH_STATE   = "/room/state";
const char *PATH_DEVICE  = "/room/device";

FirebaseData fbStream;   // dedicated connection for the live stream
FirebaseData fbWrite;    // separate connection for writes
FirebaseAuth fbAuth;
FirebaseConfig fbConfig;

// ───────────────────────────── Desired state ─────────────────────────────
struct Control {
  bool   builtinOn  = false;
  bool   fixedOn    = false;
  int    fixedBri   = 80;          // 0..100 %
  bool   lightOn    = false;
  bool   rgbOn      = false;
  int    r = 255, g = 60, b = 180; // 0..255
  int    rgbBri     = 80;          // 0..100 %
  String mode       = "static";    // static | breathe | smooth | flash | strobe | candle | police
  int    speed      = 50;          // 1..100
} ctrl;

// Every field the ESP understands, relative to /room/control
const char *FIELDS[] = {
  "builtin/on",
  "fixed/on", "fixed/brightness",
  "light/on",
  "rgb/on", "rgb/r", "rgb/g", "rgb/b", "rgb/brightness", "rgb/mode", "rgb/speed"
};

volatile bool stateDirty    = false;
unsigned long lastChangeMs  = 0;
unsigned long lastHeartbeat = 0;
unsigned long lastFrame     = 0;
bool streamStarted          = false;

// Smoothed output values (0..255 float, before brightness & gamma)
float curR = 0, curG = 0, curB = 0, curFixed = 0;
uint16_t lastOutR = 65535, lastOutG = 65535, lastOutB = 65535, lastOutFixed = 65535;

// ───────────────────────────── Helpers ─────────────────────────────
bool isTrue(const String &v) { return v == "true" || v == "1"; }

int clampInt(long v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : (int)v); }

String stripQuotes(String v) {
  v.trim();
  if (v.length() >= 2 && v[0] == '"' && v[v.length() - 1] == '"') v = v.substring(1, v.length() - 1);
  return v;
}

void applyField(const String &field, const String &raw) {
  String v = stripQuotes(raw);
  if (v == "null" || v.length() == 0) return;

  if      (field == "builtin/on")       ctrl.builtinOn = isTrue(v);
  else if (field == "fixed/on")         ctrl.fixedOn   = isTrue(v);
  else if (field == "fixed/brightness") ctrl.fixedBri  = clampInt(lround(v.toFloat()), 0, 100);
  else if (field == "light/on")         ctrl.lightOn   = isTrue(v);
  else if (field == "rgb/on")           ctrl.rgbOn     = isTrue(v);
  else if (field == "rgb/r")            ctrl.r         = clampInt(lround(v.toFloat()), 0, 255);
  else if (field == "rgb/g")            ctrl.g         = clampInt(lround(v.toFloat()), 0, 255);
  else if (field == "rgb/b")            ctrl.b         = clampInt(lround(v.toFloat()), 0, 255);
  else if (field == "rgb/brightness")   ctrl.rgbBri    = clampInt(lround(v.toFloat()), 0, 100);
  else if (field == "rgb/speed")        ctrl.speed     = clampInt(lround(v.toFloat()), 1, 100);
  else if (field == "rgb/mode")         ctrl.mode      = v;
}

String streamValueAsString(FirebaseStream &data) {
  String t = data.dataType();
  if (t == "json")    return data.jsonString();
  if (t == "boolean") return data.boolData() ? "true" : "false";
  if (t == "int")     return String(data.intData());
  if (t == "float")   return String(data.floatData(), 3);
  if (t == "double")  return String(data.doubleData(), 3);
  if (t == "string")  return data.stringData();
  return "null";
}

// Handles any stream event: full tree ("/"), a sub-tree ("/rgb") or a single value ("/rgb/r")
void streamCallback(FirebaseStream data) {
  String path = data.dataPath();
  while (path.startsWith("/")) path.remove(0, 1);
  while (path.endsWith("/"))   path.remove(path.length() - 1);

  String value = streamValueAsString(data);
  bool isJson = value.startsWith("{");
  FirebaseJson json;
  if (isJson) json.setJsonData(value);

  for (const char *f : FIELDS) {
    String field(f);
    if (field == path) {
      if (!isJson) applyField(field, value);
    } else if (isJson && (path.length() == 0 || field.startsWith(path + "/"))) {
      String rel = path.length() == 0 ? field : field.substring(path.length() + 1);
      FirebaseJsonData r;
      json.get(r, rel);
      if (r.success) applyField(field, r.stringValue);
    }
  }

  Serial.printf("[stream] %s %s\n", data.dataPath().c_str(), value.c_str());
  stateDirty = true;
  lastChangeMs = millis();
}

void streamTimeoutCallback(bool timeout) {
  if (timeout) Serial.println(F("[stream] timeout, resuming..."));
  if (!fbStream.httpConnected())
    Serial.printf("[stream] error %d: %s\n", fbStream.httpCode(), fbStream.errorReason().c_str());
}

// ───────────────────────────── Color effects (non-blocking) ─────────────────────────────
void hsvToRgb(float h, float s, float v, float &r, float &g, float &b) {
  h = fmodf(h, 1.0f) * 6.0f;
  int i = (int)h;
  float f = h - i, p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
  switch (i % 6) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q; break;
  }
}

// Maps speed 1..100 linearly onto [slow..fast]
float bySpeed(float slow, float fast) { return slow + (fast - slow) * (ctrl.speed - 1) / 99.0f; }

// Computes the target color (0..255) of the active effect and returns its smoothing factor
float computeEffect(unsigned long now, float &r, float &g, float &b) {
  const String &m = ctrl.mode;
  r = ctrl.r; g = ctrl.g; b = ctrl.b;

  if (m == "breathe") {
    float period = bySpeed(7000, 900);
    float k = 0.05f + 0.95f * (0.5f - 0.5f * cosf(2 * PI * fmodf(now, period) / period));
    r *= k; g *= k; b *= k;
    return 1.0f;
  }
  if (m == "smooth") {                       // rainbow color cycle
    float period = bySpeed(40000, 2500);
    hsvToRgb(fmodf(now, period) / period, 1, 1, r, g, b);
    r *= 255; g *= 255; b *= 255;
    return 1.0f;
  }
  if (m == "flash") {                        // jump between 7 colors
    static const uint8_t P[7][3] = {{255,0,0},{0,255,0},{0,0,255},{255,255,0},{0,255,255},{255,0,255},{255,255,255}};
    unsigned long step = (unsigned long)bySpeed(2000, 150);
    const uint8_t *c = P[(now / step) % 7];
    r = c[0]; g = c[1]; b = c[2];
    return 1.0f;
  }
  if (m == "strobe") {
    unsigned long period = (unsigned long)bySpeed(1200, 70);
    if ((now % period) > period * 0.35f) { r = g = b = 0; }
    return 1.0f;
  }
  if (m == "candle") {                       // warm flickering flame
    static unsigned long nextFlick = 0;
    static float flick = 1.0f;
    if (now >= nextFlick) {
      flick = random(45, 101) / 100.0f;
      nextFlick = now + random((long)bySpeed(220, 40), (long)bySpeed(420, 90));
    }
    r = 255 * flick; g = 95 * flick * flick; b = 12 * flick;
    return 0.25f;
  }
  if (m == "police") {                       // red / blue double blink
    unsigned long cycle = (unsigned long)bySpeed(1600, 400);
    int idx = (int)((now % cycle) / (cycle / 8.0f));
    bool on = (idx % 2) == 0;
    bool red = idx < 4;
    r = (on && red) ? 255 : 0; g = 0; b = (on && !red) ? 255 : 0;
    return 1.0f;
  }
  return 0.18f;                              // static: soft color transitions
}

uint16_t toPwm(float v255, int brightnessPct) {
  float x = (v255 / 255.0f) * (brightnessPct / 100.0f);
  if (x <= 0) return 0;
  if (x >= 1) return PWM_RANGE;
  return (uint16_t)lroundf(powf(x, GAMMA) * PWM_RANGE);
}

void writeOutputs(unsigned long now) {
  // RGB strip
  float tr = 0, tg = 0, tb = 0, alpha = 0.18f;
  if (ctrl.rgbOn) alpha = computeEffect(now, tr, tg, tb);
  curR += (tr - curR) * alpha;
  curG += (tg - curG) * alpha;
  curB += (tb - curB) * alpha;

  uint16_t oR = toPwm(curR, ctrl.rgbBri), oG = toPwm(curG, ctrl.rgbBri), oB = toPwm(curB, ctrl.rgbBri);
  if (oR != lastOutR) { analogWrite(PIN_RED,   oR); lastOutR = oR; }
  if (oG != lastOutG) { analogWrite(PIN_GREEN, oG); lastOutG = oG; }
  if (oB != lastOutB) { analogWrite(PIN_BLUE,  oB); lastOutB = oB; }

  // Fixed LED with soft fade
  float tf = ctrl.fixedOn ? 255.0f : 0.0f;
  curFixed += (tf - curFixed) * 0.15f;
  uint16_t oF = toPwm(curFixed, ctrl.fixedBri);
  if (oF != lastOutFixed) { analogWrite(PIN_FIXED, oF); lastOutFixed = oF; }

  // Relay & built-in LED
  digitalWrite(PIN_RELAY,   (ctrl.lightOn   != RELAY_ACTIVE_LOW)   ? HIGH : LOW);
  digitalWrite(PIN_BUILTIN, (ctrl.builtinOn != BUILTIN_ACTIVE_LOW) ? HIGH : LOW);
}

// ───────────────────────────── Firebase writes ─────────────────────────────
void publishState() {
  FirebaseJson j;
  j.set("builtin/on", ctrl.builtinOn);
  j.set("fixed/on", ctrl.fixedOn);
  j.set("fixed/brightness", ctrl.fixedBri);
  j.set("light/on", ctrl.lightOn);
  j.set("rgb/on", ctrl.rgbOn);
  j.set("rgb/r", ctrl.r);
  j.set("rgb/g", ctrl.g);
  j.set("rgb/b", ctrl.b);
  j.set("rgb/brightness", ctrl.rgbBri);
  j.set("rgb/mode", ctrl.mode);
  j.set("rgb/speed", ctrl.speed);
  j.set("updatedAt/.sv", "timestamp");

  if (Firebase.RTDB.updateNodeSilent(&fbWrite, PATH_STATE, &j)) {
    stateDirty = false;
  } else {
    lastChangeMs = millis();   // retry a bit later
    Serial.printf("[state] write failed: %s\n", fbWrite.errorReason().c_str());
  }
}

void publishHeartbeat() {
  FirebaseJson j;
  j.set("online", true);
  j.set("ip", WiFi.localIP().toString());
  j.set("rssi", WiFi.RSSI());
  j.set("uptime", (int)(millis() / 1000));
  j.set("firmware", FW_VERSION);
  j.set("lastSeen/.sv", "timestamp");
  if (!Firebase.RTDB.updateNodeSilent(&fbWrite, PATH_DEVICE, &j))
    Serial.printf("[heartbeat] failed: %s\n", fbWrite.errorReason().c_str());
}

// ───────────────────────────── Setup & loop ─────────────────────────────
void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print(F("Connecting to Wi-Fi"));
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED) {
    digitalWrite(PIN_BUILTIN, (millis() / 250) % 2);   // blink while connecting
    delay(250);
    Serial.print('.');
    if (millis() - start > 30000) {
      Serial.println(F("\nWi-Fi timeout, restarting"));
      ESP.restart();
    }
  }
  Serial.printf("\nConnected, IP: %s\n", WiFi.localIP().toString().c_str());
}

void setup() {
  Serial.begin(115200);
  delay(100);

  pinMode(PIN_RED, OUTPUT);
  pinMode(PIN_GREEN, OUTPUT);
  pinMode(PIN_BLUE, OUTPUT);
  pinMode(PIN_FIXED, OUTPUT);
  pinMode(PIN_RELAY, OUTPUT);
  pinMode(PIN_BUILTIN, OUTPUT);
  analogWriteRange(PWM_RANGE);
  analogWriteFreq(PWM_FREQ);
  writeOutputs(millis());   // everything OFF at boot

  connectWiFi();

  fbConfig.api_key = FIREBASE_API_KEY;
  fbConfig.database_url = FIREBASE_DATABASE_URL;
  fbAuth.user.email = DEVICE_EMAIL;
  fbAuth.user.password = DEVICE_PASSWORD;
  fbConfig.token_status_callback = tokenStatusCallback;

  fbStream.setBSSLBufferSize(4096, 1024);
  fbWrite.setBSSLBufferSize(2048, 1024);
  fbStream.setResponseSize(2048);

  Firebase.begin(&fbConfig, &fbAuth);
  Firebase.reconnectWiFi(true);
}

void loop() {
  unsigned long now = millis();

  // Start the live stream once authenticated (the library auto-reconnects it afterwards)
  if (!streamStarted && Firebase.ready()) {
    if (Firebase.RTDB.beginStream(&fbStream, PATH_CONTROL)) {
      Firebase.RTDB.setStreamCallback(&fbStream, streamCallback, streamTimeoutCallback);
      streamStarted = true;
      publishHeartbeat();
      lastHeartbeat = now;
      Serial.println(F("[stream] listening on /room/control"));
    } else {
      Serial.printf("[stream] begin failed: %s\n", fbStream.errorReason().c_str());
    }
  }

  // ~100 fps effects & outputs
  if (now - lastFrame >= 10) {
    lastFrame = now;
    writeOutputs(now);
  }

  if (!Firebase.ready()) return;

  // Confirm the applied state back to Firebase (debounced so slider drags don't flood it)
  if (stateDirty && now - lastChangeMs > 300) publishState();

  if (now - lastHeartbeat > 15000) {
    lastHeartbeat = now;
    publishHeartbeat();
  }
}
