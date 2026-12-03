#include <WiFi.h>
#include <esp_wifi.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Print.h>
#include <Update.h>
#include <esp_app_format.h>
#include <esp_app_desc.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>
#include <new>
#include <freertos/task.h>
#include "LampFactory.h"
#include "LampEffectSchema.h"
#ifdef COOL_LAMP_PAGE_GZIP
#include "LampPageGzip.generated.h"
#else
#include "LampPage.h"
#endif
#include "LampWifiSetup.h"
#include "LampControlHttpAdapter.h"
#include "LampWifiRecoveryPolicy.h"
#include "LampStyle.h"
#include "LampMeshAdapter.h"
#include "LampCommission.h"
#include "LampExperience.h"
#include "UpdatePublisher.h"
#include "LampHouseholdAdapter.h"
#include "LampRollout.h"
#include "LampRuntimeDiagnostic.h"
#include "LampHttpJson.h"
#include "LampJsonSink.h"
#include "LampUpdateAttempt.h"

LampSettings lampSettings;
LampControlHttpAdapter lampServer(80);
uint32_t lastHttpControlAt=0;
bool haveHttpControlActivity=false;
bool lampControlTrafficIdle(uint32_t now){
  return !lampServer.hasActiveClients() && !lampBluetoothConnected() &&
    (!haveHttpControlActivity || uint32_t(now-lastHttpControlAt)>=15000);
}
String lampHost;
String lampName;
uint32_t identifyUntil = 0;
bool lampIdentifyActive() { return identifyUntil && static_cast<int32_t>(identifyUntil - millis()) > 0; }
String lampAPName;
String lampToken;
bool scanActive = false;
uint32_t scanStartedAt = 0;
uint32_t scanDuration = 0;
uint32_t scanPolls = 0;
int scanCount = WIFI_SCAN_FAILED;
String scanResults = "{\"status\":\"idle\",\"networks\":[]}";
bool setupAP = false;
bool lastAPStartOK = false;
bool serverStarted = false;
bool mdnsStarted = false;
bool otaActive = false;
bool otaAccepted = false;
bool otaComplete = false;
bool browserUploadReplyRejected = false;
bool browserUploadCommitUncertain = false;
uint64_t browserUploadBootSession = 0;
bool lampMeshEnrollmentEligible(){
  uint8_t key[16]{};
  const bool paired=LampFirmwareRelay::copyFleetKey(key);
  volatile uint8_t* clear=key;for(unsigned i=0;i<16;++i)clear[i]=0;
  return !paired&&!lampSettings.ssid[0]&&!lampBluetoothHasBonds()&&lampSyncRole()==0&&
    !setupAP&&!scanActive&&!lampPairingOpen()&&!lampWifiSetupBusy()&&!lampUpdateOwnsResources()&&
    !lampFactoryResetPending()&&!lampFactoryResetArmed()&&!lampCalibrationActive();
}
uint32_t apLastActivity = 0;
uint32_t setupPulseStart = 0;
bool setupPulseActive = false;
uint32_t restartAt = 0;
bool lampNetworkRestartPending(){return restartAt!=0||otaActive||otaComplete;}
uint32_t otaLastActivity = 0;
String otaMessage;
constexpr size_t IMAGE_PREFIX_SIZE = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t);
uint8_t imagePrefix[IMAGE_PREFIX_SIZE];
size_t imagePrefixUsed = 0;
bool imageValidated = false;

// One boot-bound, one-use browser file admission. Firmware bytes remain in
// the existing 512-byte multipart chunks, never in an application-sized buffer.
struct LampBrowserUpload {
  bool prepared=false,accepted=false,hashing=false,publisher=false,markerFound=false;
  uint32_t preparedAt=0,written=0,epoch=0;
  size_t markerAt=0;
  char ticket[33]{},bootToken[33]{},text[UpdatePublisher::ManifestCapacity]{},marker[64]{};
  FirmwareManifest image{};
  const esp_partition_t* partition=nullptr;
  esp_ota_handle_t handle=0;
  mbedtls_sha256_context hash{};
};
static_assert(sizeof(LampBrowserUpload)<=640,"Keep browser preparation memory bounded");
LampBrowserUpload* browserUpload=nullptr;
constexpr uint32_t BrowserUploadPrepareMs=30000;

static_assert(LampEffects::Count == MODE_MAX, "Every mode needs a web label");

void loadLampSettings()
{
  LampSettings defaults = {};
  defaults.version = 1;
  defaults.ledCount = DEFAULT_LED_COUNT;
  defaults.milliAmps = MAX_POWER_MILLIAMPS;
  defaults.brightness = 100;
  defaults.startupMode = MODE_FIRE;
  strlcpy(defaults.adminPassword, LAMP_FACTORY_PASSWORD, sizeof(defaults.adminPassword));
  lampSettings = defaults;
  Preferences prefs;
  if (!prefs.begin("coollamp", true)) return;
  LampSettings saved = {};
  const bool found = prefs.getBytesLength("settings") == sizeof(saved) &&
                     prefs.getBytes("settings", &saved, sizeof(saved)) == sizeof(saved);
  prefs.end();
  if (!found || saved.version != 1 || saved.ledCount < 1 || saved.ledCount > MAX_LED_COUNT ||
      saved.milliAmps < 100 || saved.milliAmps > 20000 || saved.brightness < 1 ||
      saved.startupMode < 1 || saved.startupMode > LAMP_EFFECT_COUNT ||
      saved.ssid[32] != '\0' || saved.wifiPassword[63] != '\0' || saved.adminPassword[63] != '\0' ||
      strlen(saved.adminPassword) < 8) return;
  lampSettings = saved;
}

String jsonText(const String& value)
{
  String out = "\"";
  for (size_t i = 0; i < value.length(); i++) {
    const uint8_t c = value[i];
    if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
    else if (c < 32) { char escape[7]; snprintf(escape, sizeof(escape), "\\u%04x", c); out += escape; }
    else out += static_cast<char>(c);
  }
  return out + '"';
}

bool authorizedLampRequest(bool mutation)
{
  lampServer.sendHeader("Cache-Control", "no-store");
  if (!lampServer.authenticate("lamp", lampSettings.adminPassword)) {
    lampServer.requestAuthentication();
    return false;
  }
  if (mutation && lampServer.header("X-Lamp-Token") != lampToken) {
    lampServer.send(403, "text/plain", "Refresh the page and try again.");
    return false;
  }
  if(mutation && lampSyncFollowing()) {
    const String path=lampServer.uri();
    if(path=="/api/preview"||path=="/api/color"||path=="/api/effect-options"||path=="/api/defaults"||path=="/api/config"||path=="/api/vu-colors"||path=="/api/fountain-colors"||path=="/api/audio/tuning") {
      lampServer.send(409,"text/plain","This lamp is following a group. Edit the coordinator or pause grouping first.");return false;
    }
  }
  apLastActivity = millis();
  return true;
}

// Scan asynchronously so effects and HTTP requests continue while the radio scans.
void serviceLampScan()
{
  if (!scanActive) return;
  const int count = WiFi.scanComplete();
  if (count == WIFI_SCAN_RUNNING) return;
  scanActive = false;
  scanCount = count;
  scanDuration = millis() - scanStartedAt;
  if (count < 0) {
    esp_wifi_scan_stop();
    scanResults = "{\"status\":\"failed\",\"networks\":[]}";
  } else {
    // WiFi exposes result indexes as uint8_t. Bound both work and response size.
    int selected[32];
    int used = 0;
    for (int i = 0; i < count && i < 256; ++i) {
      const String ssid = WiFi.SSID(i);
      if (ssid.isEmpty()) continue;
      bool duplicate = false;
      for (int j = 0; j < used; ++j) {
        if (WiFi.SSID(selected[j]) == ssid && WiFi.encryptionType(selected[j]) == WiFi.encryptionType(i)) {
          if (WiFi.RSSI(i) > WiFi.RSSI(selected[j])) selected[j] = i;
          duplicate = true; break;
        }
      }
      if (duplicate) continue;
      if (used < 32) selected[used++] = i;
      else {
        int weakest = 0;
        for (int j = 1; j < used; ++j) if (WiFi.RSSI(selected[j]) < WiFi.RSSI(selected[weakest])) weakest = j;
        if (WiFi.RSSI(i) > WiFi.RSSI(selected[weakest])) selected[weakest] = i;
      }
    }
    for (int i = 0; i < used; ++i) for (int j = i + 1; j < used; ++j) {
      if (WiFi.RSSI(selected[j]) > WiFi.RSSI(selected[i])) { int swap = selected[i]; selected[i] = selected[j]; selected[j] = swap; }
    }
    scanResults = "{\"status\":\"complete\",\"networks\":[";
    for (int i = 0; i < used; ++i) {
      if (i) scanResults += ',';
      const int index = selected[i];
      captureLampWifiSetupNetwork(i, WiFi.SSID(index), WiFi.RSSI(index), WiFi.encryptionType(index) == WIFI_AUTH_OPEN);
      scanResults += "{\"ssid\":" + jsonText(WiFi.SSID(index));
      scanResults += ",\"rssi\":" + String(WiFi.RSSI(index));
      scanResults += ",\"open\":" + String(WiFi.encryptionType(index) == WIFI_AUTH_OPEN ? "true" : "false") + "}";
    }
    scanResults += "]}";
  }
  WiFi.scanDelete();
  finishLampWifiSetupScan(count >= 0);
}

void beginLampScan()
{
  if (!scanActive) {
    scanStartedAt = millis(); scanDuration = 0; scanPolls = 0;
    WiFi.setScanTimeout(20000);
    scanCount = WiFi.scanNetworks(true, false, false, 120);
    scanActive = scanCount == WIFI_SCAN_RUNNING;
    scanResults = scanActive ? "{\"status\":\"scanning\",\"networks\":[]}" : "{\"status\":\"failed\",\"networks\":[]}";
  }
}

void startLampScan()
{
  if (!authorizedLampRequest(true)) return;
  if (otaActive || lampRemoteUpdateBusy() || lampWifiSetupBusy() || lampFactoryResetPending()) { lampServer.send(409, "text/plain", "Wait for the firmware update, reset or Bluetooth Wi-Fi setup to finish."); return; }
  beginLampScan();
  lampServer.send(202, "application/json", scanResults);
}

bool readNumber(const char* name, uint32_t low, uint32_t high, uint32_t& result)
{
  const String value = lampServer.arg(name);
  if (value.isEmpty() || value.length() > (high > 999999 ? 7 : 6)) return false;
  result = 0;
  for (size_t i = 0; i < value.length(); i++) {
    if (value[i] < '0' || value[i] > '9') return false;
    result = result * 10 + value[i] - '0';
  }
  return result >= low && result <= high;
}

String lampEffectCatalogEntry(uint8_t mode)
{
  if (mode < 1 || mode > lampAvailableEffectCount()) return "{}";
  const bool calm = mode == 1 || mode == 2 || mode == 3 || mode == 13 || mode == 30 || mode == 32 || mode == 33 || mode >= 36;
  const char* category = lampEffectNeedsAudio(mode) ? "audio" : mode >= 4 && mode <= 12 ? "fire" : calm ? "calm" : "color";
  return lampJsonReply([&](LampJsonSink& out){
    out+="{\"id\":";out+=mode;out+=",\"name\":";out.quote(LampEffects::name(mode));
    out+=",\"category\":";out.quote(category);out+=",\"speed\":";out+=LampEffectSchema::motion(mode)?"true":"false";
    if(lampEdisonProfileMatches()||lampStyleUsesWholeStrip()){out+=",\"available\":";out+=lampEffectAvailable(mode)?"true":"false";}
    if(mode>LAMP_EFFECT_COUNT)out+=",\"startupSupported\":false";
    out+='}';
  });
}

// Read-only support snapshot. Deliberately excludes session tokens, SSIDs,
// passwords, group invitation keys and raw microphone samples.
template<class HttpMetrics>
void appendLampRuntimeTimingJson(LampJsonSink& out,const LampRuntimeMetrics::Snapshot& m,const HttpMetrics& h)
{
  const auto windowJson=[&](const LampRuntimeMetrics::Window& w){
    out.concat("{\"sequence\":");out.concat(w.sequence);out.concat(",\"startUs\":");out.concat(w.startUs);out.concat(",\"endUs\":");out.concat(w.endUs);out.concat(",\"observedThroughUs\":");out.concat(w.observedThroughUs);
    out.concat(",\"observations\":");out.concat(w.observations);out.concat(",\"animationFrames\":");out.concat(w.animationFrames);out.concat(",\"maxAnimationGapUs\":");out.concat(w.maxAnimationGapUs);out.concat(",\"animationGapOverruns\":");out.concat(w.animationGapOverruns);out.concat("}");
  };
  out.concat("{\"version\":1,\"animationGapTargetUs\":");out.concat(LampRuntimeMetrics::AnimationGapTargetUs);
  out.concat(",\"loops\":");out.concat(m.loops);out.concat(",\"shows\":");out.concat(m.shows);out.concat(",\"animationShows\":");out.concat(m.animationShows);
  out.concat(",\"maxLoopUs\":");out.concat(m.maxLoopUs);out.concat(",\"maxLoopGapUs\":");out.concat(m.maxLoopGapUs);
  out.concat(",\"maxNetworkServiceUs\":");out.concat(m.maxNetworkServiceUs);out.concat(",\"maxBluetoothServiceUs\":");out.concat(m.maxBluetoothServiceUs);out.concat(",\"maxBeforeRenderUs\":");out.concat(m.maxBeforeRenderUs);
  out.concat(",\"maxShowUs\":");out.concat(m.maxShowUs);out.concat(",\"maxFrameGapUs\":");out.concat(m.maxFrameGapUs);out.concat(",\"maxAnimationFrameGapUs\":");out.concat(m.maxAnimationFrameGapUs);out.concat(",\"animationGapOverruns\":");out.concat(m.animationGapOverruns);
  out.concat(",\"windows\":{\"durationUs\":");out.concat(LampRuntimeMetrics::WindowUs);out.concat(",\"current\":");windowJson(m.currentWindow);out.concat(",\"last\":");windowJson(m.lastWindow);out.concat("}");
  out.concat(",\"http\":{\"accepted\":");out.concat(h.accepted);out.concat(",\"rejected\":");out.concat(h.rejected);out.concat(",\"deadlines\":");out.concat(h.deadlines);out.concat(",\"cancelled\":");out.concat(h.cancelled);out.concat(",\"blockedSends\":");out.concat(h.blockedSends);
  out.concat(",\"responses\":");out.concat(h.responses);out.concat(",\"responseFailures\":");out.concat(h.responseFailures);out.concat(",\"dispatches\":");out.concat(h.dispatches);out.concat(",\"maxServiceUs\":");out.concat(h.maxServiceUs);out.concat(",\"maxDispatchUs\":");out.concat(h.maxDispatchUs);
  out.concat(",\"maxReceiveBytes\":");out.concat(h.maxReceiveBytes);out.concat(",\"maxSendBytes\":");out.concat(h.maxSendBytes);out.concat(",\"closeQueueFull\":");out.concat(h.closeQueueFull);out.concat(",\"maxConnectionMs\":");out.concat(h.maxConnectionMs);out.concat(",\"maxIdleMs\":");out.concat(h.maxIdleMs);out.concat("}}");
}
String lampRuntimeTimingJson(){
  const auto snapshot=getLampRuntimeMetrics();const auto http=lampServer.metrics();
  return lampJsonReply([&](LampJsonSink& out){appendLampRuntimeTimingJson(out,snapshot,http);});
}

String lampDiagnosticsJson()
{
  const uint32_t snapshotTime=millis();const auto firmwareSnapshot=captureLampUpdateJson();const auto audioSnapshot=captureLampAudioJson();
  const auto syncSnapshot=captureLampSyncJson(snapshotTime);const auto timingSnapshot=getLampRuntimeMetrics();const auto httpSnapshot=lampServer.metrics();
  const bool connected = WiFi.status() == WL_CONNECTED;
  wifi_ps_type_t sleepMode = WIFI_PS_NONE;
  const int powerSave = esp_wifi_get_ps(&sleepMode) == ESP_OK ? static_cast<int>(sleepMode) : -1;
  const uint32_t freeHeap=ESP.getFreeHeap(),minFreeHeap=ESP.getMinFreeHeap(),largestBlock=ESP.getMaxAllocHeap(),loopStack=uxTaskGetStackHighWaterMark(nullptr);
  const uint32_t closeStack=lampServer.closeTaskStackMinimumBytes(),channel=WiFi.channel(),apClients=WiFi.softAPgetStationNum();
  const int rssi=connected?WiFi.RSSI():0,resetReason=static_cast<int>(esp_reset_reason());
  const String identitySnapshot=lampIdentity(),hostname=lampHost+".local",address=WiFi.localIP().toString(),accessPoint=connected?WiFi.BSSIDstr():String(),subnet=WiFi.subnetMask().toString(),gateway=WiFi.gatewayIP().toString();
  const String temperatureSnapshot=lampTemperatureJson(),styleSnapshot=lampStyleJson();
  if(identitySnapshot.length()!=12||hostname.length()!=lampHost.length()+6||address.isEmpty()||subnet.isEmpty()||gateway.isEmpty()||(connected&&accessPoint.length()!=17)||temperatureSnapshot.isEmpty()||styleSnapshot.isEmpty())return String();
  String out=lampJsonReply([&](LampJsonSink& out){
  out.concat("{\"diagnosticsVersion\":1,\"deviceId\":");out.quote(identitySnapshot);
  out.concat(",\"hostname\":");out.quote(hostname);
  out.concat(",\"uptimeMs\":");out.concat(snapshotTime);out.concat(",\"resetReason\":");out.concat(resetReason);
  out.concat(",\"freeHeap\":");out.concat(freeHeap);out.concat(",\"minFreeHeap\":");out.concat(minFreeHeap);
  out.concat(",\"largestFreeBlock\":");out.concat(largestBlock);
  out.concat(",\"loopStackMinimumBytes\":");out.concat(loopStack);
  out.concat(",\"httpCloseStackMinimumBytes\":");out.concat(closeStack);
  out.concat(",\"chipTemperature\":");out.concat(temperatureSnapshot);
  out.concat(",\"wifi\":{\"connected\":");out.concat(connected ? "true" : "false");
  out.concat(",\"address\":");out.quote(address);
  out.concat(",\"rssi\":");out.concat(rssi);out.concat(",\"channel\":");out.concat(channel);
  out.concat(",\"powerSave\":");out.concat(powerSave);
  out.concat(",\"accessPoint\":");out.quote(connected ? accessPoint : String());
  out.concat(",\"subnet\":");out.quote(subnet);out.concat(",\"gateway\":");out.quote(gateway);
  out.concat(",\"setupAP\":");out.concat(setupAP ? "true" : "false");out.concat(",\"apClients\":");out.concat(apClients);out.concat("}");
  out.concat(",\"scan\":{\"active\":");out.concat(scanActive ? "true" : "false");out.concat(",\"count\":");out.concat(scanCount);
  out.concat(",\"durationMs\":");out.concat(scanActive ? snapshotTime - scanStartedAt : scanDuration);out.concat(",\"polls\":");out.concat(scanPolls);out.concat("}");
  out.concat(",\"render\":{\"frames\":");out.concat(lampRenderedFrames);out.concat(",\"maxRenderUs\":");out.concat(lampMaxRenderUs);
  out.concat(",\"power\":");out.concat(PowerOn ? "true" : "false");out.concat(",\"mode\":");out.concat(Mode);out.concat(",\"brightness\":");out.concat(Brightness);
  out.concat(",\"leds\":");out.concat(NUM_LEDS);out.concat(",\"midpoint\":");out.concat(lampMidpoint);out.concat("}");
  out.concat(",\"timing\":");appendLampRuntimeTimingJson(out,timingSnapshot,httpSnapshot);
  out.concat(",\"firmware\":");appendLampUpdateJson(out,firmwareSnapshot);
  out.concat(",\"audio\":");appendLampAudioJson(out,audioSnapshot);
  out.concat(",\"sync\":");if(!appendLampSyncJson(out,0,8,syncSnapshot)){out.fail();return;}
  out.concat(",\"lampStyle\":");out.concat(styleSnapshot);out.concat('}');
  });
  // An allocation failure can omit an entire append while leaving valid JSON.
  // Require the support snapshot's fields before reporting a successful read.
  const char* const keys[]={"diagnosticsVersion","deviceId","uptimeMs","freeHeap","minFreeHeap","largestFreeBlock","loopStackMinimumBytes","httpCloseStackMinimumBytes","chipTemperature","wifi","scan","render","timing","firmware","audio","sync","lampStyle"};
  if(!LampHttpJson::requiredKeys(out.c_str(),out.length(),keys,sizeof(keys)/sizeof(keys[0])))return String();
  const auto timing=LampHttpJson::member(out.c_str(),out.length(),"timing");
  const auto firmware=LampHttpJson::member(out.c_str(),out.length(),"firmware");
  const char* const timingKeys[]={"version","animationGapTargetUs","maxAnimationFrameGapUs","windows","http"};
  const char* const firmwareKeys[]={"version","phase","automatic","bootHealthy"};
  if(!LampHttpJson::requiredKeys(timing.bytes,timing.length,timingKeys,sizeof(timingKeys)/sizeof(timingKeys[0]))||
     !LampHttpJson::requiredKeys(firmware.bytes,firmware.length,firmwareKeys,sizeof(firmwareKeys)/sizeof(firmwareKeys[0])))return String();
  return out;
}
void sendLampDiagnostics()
{
  if (!authorizedLampRequest(false)) return;
  String snapshot=lampDiagnosticsJson();
  if(snapshot.isEmpty()){lampServer.send(503,"text/plain","Diagnostic response memory unavailable. Nothing changed.");return;}
  lampServer.send(200, "application/json", std::move(snapshot));
}

// Bounded immutable text captures precede reservation of the full reply.
bool captureLampNetworkText(char* destination,size_t capacity,const String& value)
{
  const size_t length=value.length();
  if(!length||length>=capacity||strlen(value.c_str())!=length)return false;
  memcpy(destination,value.c_str(),length+1);return true;
}
struct LampNetworkAddressWriter : Print {
  char* destination;size_t capacity,used=0;bool good=true;
  LampNetworkAddressWriter(char* bytes,size_t size):destination(bytes),capacity(size){if(capacity)destination[0]=0;}
  size_t write(uint8_t byte) override {
    if(!good||!byte||used+1>=capacity){good=false;return 0;}
    destination[used++]=char(byte);destination[used]=0;return 1;
  }
};
bool captureLampNetworkAddress(char* destination,size_t capacity,const IPAddress& address)
{
  LampNetworkAddressWriter writer(destination,capacity);
  const size_t written=address.printTo(writer);
  return writer.good&&writer.used&&written==writer.used;
}

void sendLampState()
{
  if (!authorizedLampRequest(false)) return;
  const String statePath=lampServer.uri();
  if(statePath.isEmpty()){lampServer.send(503,"text/plain","State response memory unavailable. Nothing changed.");return;}
  const bool currentView=statePath=="/api/state/current"||(lampServer.controlActive()&&lampServer.hasArg("view"));
  if(currentView&&!(lampServer.controlActive()?lampServer.controlConfidential()&&lampServer.arg("view")=="current":lampServer.fieldsAllowed(nullptr,0))){lampServer.send(400,"text/plain","Invalid state view.");return;}
  const uint32_t snapshotTime=millis();
  const uint8_t effectCount=lampAvailableEffectCount();
  const auto firmwareSnapshot=captureLampUpdateJson();const auto audioSnapshot=captureLampAudioJson();
  const auto syncSnapshot=captureLampSyncJson(snapshotTime);
  char identitySnapshot[13]{},hostname[64]{},address[64]{},gateway[64]{},dns0[64]{},dns1[64]{};
  if(!captureLampNetworkText(identitySnapshot,sizeof(identitySnapshot),lampIdentity())||strlen(identitySnapshot)!=12||
     !captureLampNetworkText(hostname,sizeof(hostname)-6,lampHost)){lampServer.send(503,"text/plain","State response memory unavailable. Nothing changed.");return;}
  memcpy(hostname+lampHost.length(),".local",7);
  const bool wifiConnected=WiFi.status()==WL_CONNECTED;
  if(!captureLampNetworkAddress(address,sizeof(address),WiFi.localIP())||
     !captureLampNetworkAddress(gateway,sizeof(gateway),WiFi.gatewayIP())||
     !captureLampNetworkAddress(dns0,sizeof(dns0),WiFi.dnsIP(0))||
     !captureLampNetworkAddress(dns1,sizeof(dns1),WiFi.dnsIP(1))){lampServer.send(503,"text/plain","State response memory unavailable. Nothing changed.");return;}
  String state=lampJsonReply([&](LampJsonSink& state){
  state.concat("{\"deviceId\":");state.quote(identitySnapshot);
  if(!lampServer.controlActive()){state.concat(",\"token\":");state.quote(lampToken);}
  state.concat(",\"name\":");state.quote(lampName);state.concat(",\"uptimeMs\":");state.concat(snapshotTime);
  state.concat(",\"controlVersion\":1");
  if(currentView)state.concat(",\"stateView\":1");
  state.concat(",\"apiVersion\":2,\"startupMode\":");state.concat(lampEffectAvailable(lampSettings.startupMode) ? lampSettings.startupMode : MODE_FIRE);state.concat(",\"startupBrightness\":");state.concat(lampSettings.brightness);
  state.concat(",\"catalogVersion\":1");
  state.concat(",\"factoryReset\":true");
  state.concat(",\"usingDefaultPassword\":");state.concat(lampUsesFactoryPassword(lampSettings.adminPassword) ? "true" : "false");
  state.concat(",\"protocol\":");state.concat(LAMP_PROTOCOL_VERSION);
  state.concat(",\"firmware\":");appendLampUpdateJson(state,firmwareSnapshot);
  state.concat(",\"audio\":");appendLampAudioJson(state,audioSnapshot);
  // Keep the complete lighting/settings/status reply within the shared 8 KiB
  // bound. Route hints continue on /api/sync/page; durable order is never cut.
  state.concat(",\"sync\":");if(!appendLampSyncJson(state,0,1,syncSnapshot)){state.fail();return;}
  state.concat(",\"lampStyle\":");appendLampStyleJson(state);
  state.concat(",\"calibration\":{\"active\":");state.concat(lampCalibrationActive()?"true":"false");state.concat(",\"position\":");state.concat(lampCalibrationPosition());state.concat(",\"kind\":\"");state.concat((lampCalibrationCenter()?"center":"leds"));state.concat("\",\"centerSupported\":");state.concat(lampStyleUsesWholeStrip()?"false":"true");state.concat("}");
  state.concat(",\"rotation\":{\"enabled\":");state.concat(lampRotation.enabled?"true":"false");state.concat(",\"random\":");state.concat(lampRotation.random?"true":"false");state.concat(",\"category\":");state.concat(lampRotation.category);state.concat(",\"seconds\":");state.concat(lampRotation.seconds);state.concat("}");
  state.concat(",\"fountainColors\":[");
  for(unsigned i=0;i<3;++i){if(i)state.concat(',');const auto c=fountainPaletteColor(i);state.concat("[");state.concat(c.r);state.concat(",");state.concat(c.g);state.concat(",");state.concat(c.b);state.concat("]");}
  state.concat("]");
  state.concat(",\"vuColors\":[");
  for(unsigned i=0;i<3;++i){if(i)state.concat(',');const auto c=renderVuColor(i);state.concat("[");state.concat(c.r);state.concat(",");state.concat(c.g);state.concat(",");state.concat(c.b);state.concat("]");}
  state.concat("]");
  state.concat(",\"midpoint\":");state.concat(lampMidpoint);state.concat(",\"effectiveMidpoint\":");state.concat(lampSplitCount(NUM_LEDS, lampMidpoint));
  state.concat(",\"motionVersion\":1,\"motionPath\":");if(!lampStyleUsesWholeStrip()&&lampMotionPathSaveUncertain())state.concat("null");else state.concat(lampEffectiveMotionPath());
  state.concat(",\"mode\":");state.concat(Mode);state.concat(",\"brightness\":");state.concat(Brightness);
  state.concat(",\"leds\":");state.concat(NUM_LEDS);state.concat(",\"milliamps\":");state.concat(lampSettings.milliAmps);
  state.concat(",\"power\":");state.concat(PowerOn ? "true" : "false");
  state.concat(",\"ssid\":");state.quote(lampSettings.ssid);
  state.concat(",\"connected\":");state.concat(wifiConnected ? "true" : "false");
  state.concat(",\"address\":");state.quote(address);
  state.concat(",\"gateway\":");state.quote(gateway);
  state.concat(",\"dns\":[");state.quote(dns0);state.concat(",");state.quote(dns1);state.concat("]");
  state.concat(",\"hostname\":");state.quote(hostname);state.concat(",\"effects\":[");
  for (size_t i = 0; i < effectCount; i++) { if (i) state.concat(','); state.quote(LampEffects::name(i+1)); }
  state.concat("],\"colors\":[");
  for (uint16_t mode = 1; mode <= effectCount; ++mode) {
    if (mode > 1) state.concat(',');
    if(currentView&&mode!=Mode){state.concat("null");continue;}
    const auto c = getLampColor(mode);
    state.concat("[");state.concat(c.enabled);state.concat(",");state.concat(c.r);state.concat(",");state.concat(c.g);state.concat(",");state.concat(c.b);state.concat("]");
  }
  state.concat("],\"effectOptions\":[");
  for (uint16_t mode=1;mode<=effectCount;++mode) {
    if(mode>1) state.concat(',');if(currentView&&mode!=Mode){state.concat("null");continue;} const auto o=getLampEffectOptions(mode);
    state.concat("[");state.concat(o.speed);state.concat(",");state.concat(o.intensity);state.concat(",");state.concat(o.dual);state.concat(",");state.concat(o.r);state.concat(",");state.concat(o.g);state.concat(",");state.concat(o.b);state.concat("]");
  }
  state.concat("]}");
  });
  if(state.isEmpty()){lampServer.send(503,"text/plain","State response memory unavailable. Nothing changed.");return;}
  // Every member is appended through the strict counted sink. A short or
  // dishonest concat fails its exact byte count, even if JSON is still valid.
  lampServer.send(200, "application/json", std::move(state));
}

LampControlReply lampControlRequest(uint8_t endpoint,bool mutation,const String& form,bool confidential) {
  return lampServer.executeControl(endpoint,mutation,form,confidential);
}
String lampControlSnapshotJson() {
  auto response=lampControlRequest(LampControlEndpoint::State,false,String());
  return response.status==200?std::move(response.body):String("{}");
}

void saveLampConfiguration()
{
  if (!authorizedLampRequest(true)) return;
  if (otaActive || lampRemoteUpdateBusy() || lampWifiSetupBusy()) { lampServer.send(409, "text/plain", "Wait for the firmware update or Bluetooth Wi-Fi setup to finish."); return; }
  uint32_t count, powerLimit, brightness, mode;
  if (!readNumber("leds", 1, MAX_LED_COUNT, count) || !readNumber("milliamps", 100, 20000, powerLimit) ||
      !readNumber("brightness", 1, 255, brightness) || !readNumber("mode", 1, LAMP_EFFECT_COUNT, mode) || !lampEffectAvailable(uint8_t(mode))) {
    lampServer.send(400, "text/plain", "Check LED count, power limit, brightness, and effect."); return;
  }
  LampSettings next = lampSettings;
  uint32_t microphone=0;
  const bool updateMicrophone=lampServer.hasArg("microphoneInstalled");
  if(updateMicrophone&&!readNumber("microphoneInstalled",0,1,microphone)){lampServer.send(400,"text/plain","Choose whether a microphone is installed.");return;}
  next.ledCount = count; next.milliAmps = powerLimit; next.brightness = brightness; next.startupMode = mode;
  const String ssid = lampServer.hasArg("ssid") ? lampServer.arg("ssid") : String(next.ssid);
  const String wifiPass = lampServer.arg("wifiPassword");
  const String adminPass = lampServer.arg("adminPassword");
  if (ssid.length() > 32 || wifiPass.length() > 63 || (!wifiPass.isEmpty() && wifiPass.length() < 8) ||
      (!adminPass.isEmpty() && (adminPass.length() < 8 || adminPass.length() > 63))) {
    lampServer.send(400, "text/plain", "Wi-Fi passwords need 8–63 characters; access passwords need 8–63. Network names are at most 32 bytes."); return;
  }
  if (lampServer.arg("forgetWifi") == "1") {
    memset(next.ssid, 0, sizeof(next.ssid)); memset(next.wifiPassword, 0, sizeof(next.wifiPassword));
  } else if(lampServer.hasArg("ssid") || !wifiPass.isEmpty() || lampServer.arg("openNetwork") == "1") {
    if (ssid != String(next.ssid) && !ssid.isEmpty() && wifiPass.isEmpty() && lampServer.arg("openNetwork") != "1") {
      lampServer.send(400, "text/plain", "Enter the new network password or select the password-free network option."); return;
    }
    memset(next.ssid, 0, sizeof(next.ssid)); strlcpy(next.ssid, ssid.c_str(), sizeof(next.ssid));
    if (ssid.isEmpty() || lampServer.arg("openNetwork") == "1") memset(next.wifiPassword, 0, sizeof(next.wifiPassword));
    else if (!wifiPass.isEmpty()) { memset(next.wifiPassword, 0, sizeof(next.wifiPassword)); strlcpy(next.wifiPassword, wifiPass.c_str(), sizeof(next.wifiPassword)); }
  }
  if (!adminPass.isEmpty()) { memset(next.adminPassword, 0, sizeof(next.adminPassword)); strlcpy(next.adminPassword, adminPass.c_str(), sizeof(next.adminPassword)); }
  Preferences prefs;
  if (!prefs.begin("coollamp", false)) { lampServer.send(500, "text/plain", "Could not open saved settings. Nothing changed."); return; }
  const bool previousMicrophone=lampHasMicrophone();
  if(updateMicrophone&&!saveLampMicrophoneInstalled(microphone)){prefs.end();lampServer.send(500,"text/plain","Could not save microphone settings. Configuration was not changed.");return;}
  const bool saved = prefs.putBytes("settings", &next, sizeof(next)) == sizeof(next);
  prefs.end();
  if (!saved) {const bool restored=!updateMicrophone||saveLampMicrophoneInstalled(previousMicrophone);lampServer.send(500,"text/plain",restored?"Settings could not be saved. Nothing changed.":"Settings could not be saved and microphone rollback was not confirmed. Read the lamp settings before retrying.");return;}
  if (!saveLampColors()) { lampServer.send(500, "text/plain", "Settings saved, but colors could not be saved. Please retry."); return; }
  lampServer.send(200, "text/plain", "Saved. Restarting… If needed, hold the knob for three seconds to reopen setup. On home Wi-Fi, use http://" + lampHost + ".local/");
  restartAt = millis() + 1200;
}

void clearLampBrowserUpload(bool release)
{
  if(!browserUpload)return;
  if(browserUpload->handle)esp_ota_abort(browserUpload->handle);
  if(browserUpload->hashing)mbedtls_sha256_free(&browserUpload->hash);
  if(release&&browserUpload->accepted)releaseLampManualUpdate();
  volatile uint8_t* bytes=reinterpret_cast<volatile uint8_t*>(browserUpload);
  for(size_t i=0;i<sizeof(*browserUpload);++i)bytes[i]=0;
  delete browserUpload;browserUpload=nullptr;
}

void serviceLampBrowserUpload(uint32_t now)
{
  if(browserUpload&&browserUpload->prepared&&!browserUpload->accepted&&uint32_t(now-browserUpload->preparedAt)>=BrowserUploadPrepareMs)clearLampBrowserUpload(false);
}

void prepareLampBrowserUpload()
{
  if(!authorizedLampRequest(true))return;
  serviceLampBrowserUpload(millis());
  const char* const fields[]={"deviceId","manifest"};
  if(!lampServer.fieldsAllowed(fields,2)||lampServer.arg("deviceId")!=lampIdentity()){
    lampServer.send(400,"text/plain","The selected lamp could not be verified. Nothing started.");return;
  }
  if(browserUpload||otaActive||otaComplete||restartAt||lampUpdateOwnsResources()||!lampRolloutAllowsUnpinnedUpdate()){
    lampServer.send(409,"text/plain","Another update or saved group update is pending. Nothing started.");return;
  }
  String text=lampServer.arg("manifest");
  if(text.isEmpty()||text.length()>=UpdatePublisher::ManifestCapacity||strlen(text.c_str())!=text.length()){
    lampServer.send(400,"text/plain","Choose a matching CoolLamp firmware file and release information. Nothing started.");return;
  }
  // Shared form decoding deliberately rejects control bytes. This endpoint's
  // printable wire separators reconstruct canonical signed LF bytes exactly;
  // none of the strict manifest fields can contain a literal '|'.
  unsigned lines=0;
  for(size_t i=0;i<text.length();++i){
    const uint8_t byte=text[i];
    if(byte<32||byte>=127){lampServer.send(400,"text/plain","Invalid release information. Nothing started.");return;}
    if(byte=='|'){text[i]='\n';++lines;}
  }
  if((lines!=6&&lines!=9)||text[text.length()-1]!='\n'){lampServer.send(400,"text/plain","Invalid release information separators. Nothing started.");return;}
  browserUpload=new(std::nothrow)LampBrowserUpload;
  if(!browserUpload){lampServer.send(503,"text/plain","Upload memory unavailable. Nothing started.");return;}
  memcpy(browserUpload->text,text.c_str(),text.length()+1);
  bool valid=false;
  if(!strncmp(browserUpload->text,"COOLLAMP-OTA-2\n",15)){
    UpdatePublisher::Manifest signedImage{};
    valid=UpdatePublisher::verifyProvisioned(browserUpload->text,text.length(),signedImage);
    if(valid){browserUpload->image=signedImage.image;browserUpload->epoch=signedImage.epoch;browserUpload->publisher=true;}
  }else if(!UpdatePublisher::enforced()){
    // The legacy parser modifies its input. Preserve the original metadata.
    char copy[UpdatePublisher::ManifestCapacity];memcpy(copy,browserUpload->text,text.length()+1);
    valid=parseFirmwareManifest(copy,browserUpload->image);
    const uint16_t current[]={LAMP_VERSION_MAJOR,LAMP_VERSION_MINOR,LAMP_VERSION_PATCH};
    valid=valid&&!firmwareIsNewer(current,browserUpload->image.version);
  }
  if(!valid){clearLampBrowserUpload(false);lampServer.send(400,"text/plain","Release information was invalid, older than this lamp, or not signed by its publisher. Nothing started.");return;}
  snprintf(browserUpload->ticket,sizeof(browserUpload->ticket),"%08lx%08lx%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random(),(unsigned long)esp_random(),(unsigned long)esp_random());
  strlcpy(browserUpload->bootToken,lampToken.c_str(),sizeof(browserUpload->bootToken));
  snprintf(browserUpload->marker,sizeof(browserUpload->marker),"COOLLAMP-PUBLIC-%u.%u.%u",browserUpload->image.version[0],browserUpload->image.version[1],browserUpload->image.version[2]);
  browserUpload->prepared=true;browserUpload->preparedAt=millis();
  char boot[17];snprintf(boot,sizeof(boot),"%016llx",(unsigned long long)browserUploadBootSession);
  lampServer.send(200,"application/json",String("{\"deviceId\":")+jsonText(lampIdentity())+",\"boot\":\""+boot+"\",\"ticket\":\""+browserUpload->ticket+"\"}");
}

void sendLampBrowserUploadStatus()
{
  if(!authorizedLampRequest(false))return;
  FirmwareManifest installed{};const bool known=LampFirmwareRelay::runningManifest(installed);
  char digest[65]{};
  if(known)formatFirmwareHex(installed.sha256,32,digest);
  char boot[17];snprintf(boot,sizeof(boot),"%016llx",(unsigned long long)browserUploadBootSession);
  const auto update=getLampUpdateStatus();
  lampServer.send(200,"application/json",String("{\"deviceId\":")+jsonText(lampIdentity())+",\"boot\":\""+boot+"\",\"version\":\""+LAMP_FIRMWARE_VERSION+"\",\"healthy\":"+(lampBootHealthy()?"true":"false")+",\"receiving\":"+(update.receiving?"true":"false")+",\"installedKnown\":"+(known?"true":"false")+",\"size\":"+String(known?installed.size:0)+",\"sha256\":\""+digest+"\"}");
}

void failLampUpdate(const String& message)
{
  clearLampBrowserUpload(false);
  if (Update.isRunning()) Update.abort();
  finishLampManualUpdate(false);
  otaAccepted = false; otaActive = false; otaComplete = false; otaMessage = message; lampServer.acceptUpload(false);
}

void receiveLampPinnedBrowserUpdate()
{
  auto& upload=lampServer.upload();
  if(upload.status==UPLOAD_FILE_START){
    browserUploadReplyRejected=true;
    // A duplicate, foreign or expired start never reserves the updater or
    // tears down another admitted receiver. The server has one upload owner.
    serviceLampBrowserUpload(millis());
    const bool proof=browserUpload&&browserUpload->prepared&&!browserUpload->accepted&&strlen(upload.name.c_str())==41&&
      !strcmp(upload.name.c_str()+9,browserUpload->ticket)&&!strcmp(browserUpload->bootToken,lampToken.c_str());
    if(!proof||!lampServer.authenticate("lamp",lampSettings.adminPassword)||lampServer.header("X-Lamp-Token")!=lampToken){otaMessage="Upload approval expired or belongs to another lamp. Nothing started.";return;}
    if(!lampRolloutAllowsUnpinnedUpdate()||restartAt||!reserveLampManualUpdate()){clearLampBrowserUpload(false);otaMessage="Another update operation is active. Nothing started.";return;}
    browserUpload->prepared=false;browserUpload->accepted=true;browserUploadReplyRejected=false;
    otaComplete=false;otaAccepted=true;otaActive=true;otaLastActivity=millis();imagePrefixUsed=0;imageValidated=false;
    beginLampManualUpdateCue();setLampManualUpdateCueProgress(0,browserUpload->image.size);
    browserUpload->partition=esp_ota_get_next_update_partition(nullptr);
    if(!browserUpload->partition||browserUpload->partition==esp_ota_get_running_partition()||browserUpload->partition->size<2031616||esp_ota_begin(browserUpload->partition,OTA_WITH_SEQUENTIAL_WRITES,&browserUpload->handle)!=ESP_OK){failLampUpdate("This lamp could not prepare its update slot. Existing software remains selected.");return;}
    mbedtls_sha256_init(&browserUpload->hash);browserUpload->hashing=true;
    if(mbedtls_sha256_starts(&browserUpload->hash,0)){failLampUpdate("Could not verify this file. Existing software remains selected.");return;}
    lampServer.acceptUpload(true);return;
  }
  if(!browserUpload||!browserUpload->accepted)return;
  if(upload.status==UPLOAD_FILE_ABORTED){failLampUpdate("Upload interrupted before installation. Existing software remains selected.");return;}
  if(upload.status==UPLOAD_FILE_WRITE){
    const size_t size=upload.currentSize;
    if(!size||size>512||size>browserUpload->image.size-browserUpload->written||mbedtls_sha256_update(&browserUpload->hash,upload.buf,size)){failLampUpdate("File size or verification failed. Existing software remains selected.");return;}
    const size_t markerLength=strlen(browserUpload->marker)+1;
    for(size_t i=0;i<size;++i){
      if(upload.buf[i]==uint8_t(browserUpload->marker[browserUpload->markerAt])){if(++browserUpload->markerAt==markerLength){browserUpload->markerFound=true;browserUpload->markerAt=0;}}
      else browserUpload->markerAt=upload.buf[i]==uint8_t(browserUpload->marker[0])?1:0;
    }
    size_t consumed=0;
    if(!imageValidated){
      const size_t take=min(size,IMAGE_PREFIX_SIZE-imagePrefixUsed);memcpy(imagePrefix+imagePrefixUsed,upload.buf,take);imagePrefixUsed+=take;consumed=take;
      if(imagePrefixUsed==IMAGE_PREFIX_SIZE){
        esp_image_header_t header;esp_app_desc_t app;memcpy(&header,imagePrefix,sizeof(header));memcpy(&app,imagePrefix+sizeof(header)+sizeof(esp_image_segment_header_t),sizeof(app));
        if(header.magic!=ESP_IMAGE_HEADER_MAGIC||header.chip_id!=CONFIG_IDF_FIRMWARE_CHIP_ID||app.magic_word!=ESP_APP_DESC_MAGIC_WORD||esp_ota_write(browserUpload->handle,imagePrefix,IMAGE_PREFIX_SIZE)!=ESP_OK){failLampUpdate("Choose the matching ESP32-C3 CoolLamp application file. Existing software remains selected.");return;}
        imageValidated=true;
      }
    }
    if(imageValidated&&consumed<size&&esp_ota_write(browserUpload->handle,upload.buf+consumed,size-consumed)!=ESP_OK){failLampUpdate("Firmware write failed. Existing software remains selected.");return;}
    browserUpload->written+=size;otaLastActivity=millis();
    setLampManualUpdateCueProgress(imageValidated?browserUpload->written:0,browserUpload->image.size);return;
  }
  if(upload.status==UPLOAD_FILE_END){
    uint8_t digest[32];
    if(browserUpload->written!=browserUpload->image.size||!imageValidated||!browserUpload->markerFound||mbedtls_sha256_finish(&browserUpload->hash,digest)||memcmp(digest,browserUpload->image.sha256,32)){failLampUpdate("File verification failed. Existing software remains selected.");return;}
    mbedtls_sha256_free(&browserUpload->hash);browserUpload->hashing=false;
    const auto handle=browserUpload->handle;browserUpload->handle=0;
    if(esp_ota_end(handle)!=ESP_OK||
       (browserUpload->publisher&&(!UpdatePublisher::retainManifest(browserUpload->text,strlen(browserUpload->text))||!UpdatePublisher::recordEpoch(browserUpload->epoch)))||
       !LampUpdateAttempt::prepare(browserUpload->image,true)){failLampUpdate("Installation could not be committed. Existing software remains selected.");return;}
    browserUploadCommitUncertain=true;
    if(esp_ota_set_boot_partition(browserUpload->partition)!=ESP_OK){
      // A failed boot-metadata write may have taken effect. Keep the single
      // updater reservation until reboot; never authorize a cross-route retry.
      clearLampBrowserUpload(false);otaActive=false;otaAccepted=false;lampServer.acceptUpload(false);
      finishLampManualUpdate(false,true);
      otaMessage="Installation result is unconfirmed. Keep the lamp powered and check its installed software; do not resend this file.";return;
    }
    browserUploadCommitUncertain=false;
    // The exact verified artifact was boot-selected once. Retain update
    // ownership until restart; a lost final reply must only reconcile it.
    clearLampBrowserUpload(false);otaComplete=true;otaActive=false;otaAccepted=false;finishLampManualUpdate(true);otaMessage="File verified. The lamp is restarting; installation will be checked afterward.";
  }
}

void receiveLampUpdate()
{
  auto& upload = lampServer.upload();
  if(!strncmp(upload.name.c_str(),"firmware-",9)){receiveLampPinnedBrowserUpdate();return;}
  if (upload.status == UPLOAD_FILE_START) {
    if(otaComplete||browserUploadCommitUncertain){browserUploadReplyRejected=true;return;}
    browserUploadReplyRejected=false;
    otaComplete = false; otaAccepted = false; otaMessage = "Update did not finish.";
    imagePrefixUsed = 0; imageValidated = false;
    if (!lampServer.authenticate("lamp", lampSettings.adminPassword) || lampServer.header("X-Lamp-Token") != lampToken) {
      otaMessage = "Not authorized. Refresh the setup page and sign in."; return;
    }
    if(UpdatePublisher::enforced()){otaMessage="This lamp requires a publisher-signed update. Use the verified internet or phone update path.";return;}
    if(!lampRolloutAllowsUnpinnedUpdate()){otaMessage="This group has a pinned staged update. Finish or reconcile its rollout before using an unpinned service upload.";return;}
    if (!reserveLampManualUpdate()) { otaMessage = "Another update operation is active. Try again when it finishes."; return; }
    clearLampBrowserUpload(false);
    beginLampManualUpdateCue();
    otaAccepted = true; otaActive = true; otaLastActivity = millis(); lampServer.acceptUpload(true);
  } else if (upload.status == UPLOAD_FILE_WRITE && otaAccepted) {
    otaLastActivity = millis();
    size_t offset = 0;
    if (!imageValidated) {
      const size_t needed = IMAGE_PREFIX_SIZE - imagePrefixUsed;
      const size_t take = upload.currentSize < needed ? upload.currentSize : needed;
      memcpy(imagePrefix + imagePrefixUsed, upload.buf, take);
      imagePrefixUsed += take; offset += take;
      if (imagePrefixUsed < IMAGE_PREFIX_SIZE) return;
      esp_image_header_t header; esp_app_desc_t app;
      memcpy(&header, imagePrefix, sizeof(header));
      memcpy(&app, imagePrefix + sizeof(header) + sizeof(esp_image_segment_header_t), sizeof(app));
      if (header.magic != ESP_IMAGE_HEADER_MAGIC || header.chip_id != CONFIG_IDF_FIRMWARE_CHIP_ID || app.magic_word != ESP_APP_DESC_MAGIC_WORD) {
        failLampUpdate("Choose an ESP32-C3 application .ino.bin file, not a bootloader or merged image."); return;
      }
      if (!Update.begin(UPDATE_SIZE_UNKNOWN, U_FLASH)) { failLampUpdate("Cannot start update: " + String(Update.errorString())); return; }
      imageValidated = true;
      if (Update.write(imagePrefix, IMAGE_PREFIX_SIZE) != IMAGE_PREFIX_SIZE) { failLampUpdate("Could not write firmware header."); return; }
      setLampManualUpdateCueProgress(Update.progress());
    }
    if (offset < upload.currentSize && Update.write(upload.buf + offset, upload.currentSize - offset) != upload.currentSize - offset) {
      failLampUpdate("Firmware write failed: " + String(Update.errorString()));
    }
    if(otaAccepted&&imageValidated)setLampManualUpdateCueProgress(Update.progress());
  } else if (upload.status == UPLOAD_FILE_END && otaAccepted) {
    if (!imageValidated) { failLampUpdate("Firmware verification failed. Existing firmware remains selected."); return; }
    if(!Update.end(true)){
      // Core3.3.11 end() can fail after attempting boot-metadata activation.
      // Keep the owner and reconcile after reboot rather than replaying it.
      browserUploadCommitUncertain=true;otaAccepted=false;otaActive=false;lampServer.acceptUpload(false);
      finishLampManualUpdate(false,true);otaMessage="Installation result is unconfirmed. Keep the lamp powered and check its installed software; do not resend this file.";return;
    }
    otaComplete=true;otaActive=false;otaAccepted=false;finishLampManualUpdate(true);otaMessage="Firmware verified. Restarting…";
  } else if (upload.status == UPLOAD_FILE_ABORTED && otaAccepted) {
    failLampUpdate("Upload interrupted. Existing firmware remains selected.");
  }
}

__attribute__((noinline,optimize("Oz"))) void serveLampUpdateJob()
{
  const bool post=lampServer.method()==HTTP_POST;if(!authorizedLampRequest(post))return;
  int status=0;bool contractV2=false;
  if(post){
    LampUpdateJob::SubmitResult result;
    // Any malformed hybrid without targetId is rejected by the legacy field
    // allowlist below, so one discriminator preserves the same fail-closed API.
    const bool exact=lampServer.hasArg("targetId");
    contractV2=exact;
    const char* const fields[]={"jobId","version","sha256","targetId","ownerId","route","size"};
    if(!lampServer.fieldsAllowed(fields,exact?7:3))result=LampUpdateJob::Invalid;
    else if(exact){
      uint32_t size=0;const char* route=lampServer.argView("route");
      // Bridge-owned jobs are admitted by the authenticated relay path, not by
      // this direct Internet endpoint. Fail closed until that owner handoff is
      // wired so a bridge receipt can never start the lamp's Internet worker.
      if(route[0]!='1'||route[1]||!readNumber("size",288,2031616,size))result=LampUpdateJob::Invalid;
      else result=submitLampUpdateJob({lampServer.argView("jobId"),lampServer.argView("targetId"),lampServer.argView("ownerId"),lampServer.argView("version"),lampServer.argView("sha256"),size,LampUpdateJob::Internet});
    }else result=submitLampUpdateJob({lampServer.argView("jobId"),nullptr,nullptr,lampServer.argView("version"),lampServer.argView("sha256"),0,LampUpdateJob::NoRoute});
    if(result==LampUpdateJob::Invalid)status=400;
    else status=result==LampUpdateJob::Conflict?409:result==LampUpdateJob::StorageUnavailable?503:202;
  }else{
    const char* requested=lampServer.argView("jobId");const auto snapshot=LampUpdateJob::capture();
    contractV2=!strcmp(lampServer.argView("updateJobContract"),"2");
    if(!snapshot.storageReady)status=503;
    else if(!*requested)status=400;
    else status=snapshot.state==LampUpdateJob::None||strcmp(snapshot.jobId,requested)?404:200;
  }
  if(status==400||status==404)lampServer.send_P(status,"text/plain","Update job unavailable.");
  else lampServer.send(status,"application/json",lampUpdateJson(contractV2));
}

void beginLampNetwork()
{
  beginLampWifiSetupDiagnostics();
  browserUploadBootSession=(uint64_t(esp_random())<<32)|esp_random();if(!browserUploadBootSession)browserUploadBootSession=1;
  const uint64_t mac = ESP.getEfuseMac();
  char suffix[7]; snprintf(suffix, sizeof(suffix), "%02X%02X%02X", static_cast<uint8_t>(mac >> 24), static_cast<uint8_t>(mac >> 32), static_cast<uint8_t>(mac >> 40));
  lampHost = String("coollamp-") + suffix; lampHost.toLowerCase();
  lampAPName = String("CoolLamp-") + suffix;
  lampName = lampAPName;
  Preferences names;
  if (names.begin("coollamp", true)) { lampName = names.getString("name", lampAPName); names.end(); }
  char token[33]; snprintf(token, sizeof(token), "%08lx%08lx%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random(), (unsigned long)esp_random(), (unsigned long)esp_random());
  lampToken = token;
  const char* headers[] = {"X-Lamp-Token"};
  lampServer.collectHeaders(headers, 1);
  // Stateless callbacks share std::function's function-pointer manager instead
  // of retaining a separate manager and exception record for every lambda.
  lampServer.on("/", HTTP_GET, +[]() {
    if (!authorizedLampRequest(false)) return;
    lampServer.sendHeader("X-Content-Type-Options", "nosniff");
    lampServer.sendHeader("X-Frame-Options", "DENY");
#ifdef COOL_LAMP_PAGE_GZIP
    lampServer.sendHeader("Content-Encoding","gzip");
    lampServer.send_P(200,"text/html; charset=utf-8",reinterpret_cast<const char*>(LAMP_PAGE_GZIP),LAMP_PAGE_GZIP_SIZE);
#else
    lampServer.send_P(200, "text/html; charset=utf-8", LAMP_PAGE);
#endif
  });
  lampServer.on("/api/state", HTTP_GET, sendLampState);
  lampServer.on("/api/state/current", HTTP_GET, sendLampState);
  lampServer.on("/api/descriptor",HTTP_GET,+[](){if(!authorizedLampRequest(false))return;lampServer.send(200,"application/json",lampDescriptorJson());});
  lampServer.on("/api/revision",HTTP_GET,+[](){if(!authorizedLampRequest(false))return;lampServer.send(200,"application/json",lampRevisionJson());});
  lampServer.on("/api/state/patch",HTTP_POST,handleLampStatePatch);
  lampServer.on("/api/appearance/save",HTTP_POST,handleLampAppearanceSave);
  lampServer.on("/api/receipt",HTTP_POST,handleLampReceipt);
  lampServer.on("/api/firmware/policy",HTTP_POST,handleLampUpdatePolicy);
  lampServer.on("/api/household",HTTP_POST,handleLampHouseholdAdmin);
  lampServer.on("/api/household/challenge",HTTP_POST,handleLampHouseholdChallenge);
  lampServer.on("/api/household/control",HTTP_POST,handleLampHouseholdControl);
  lampServer.on("/api/group/remove",HTTP_POST,+[](){
    if(!authorizedLampRequest(true))return;const char* const fields[]={"target","order","session"};
    if(!lampServer.fieldsAllowed(fields,3)){lampServer.send(400,"text/plain","Invalid group removal fields.");return;}
    const auto reply=removeLampGroupMember(lampServer.arg("target"),lampServer.arg("order"),lampServer.arg("session"));lampServer.send(reply.status,"application/json",reply.body);
  });
  lampServer.on("/api/firmware/rollout",HTTP_POST,+[](){
    if(!authorizedLampRequest(true))return;const char* const fields[]={"action","manifest","command","ticket","target","targetBoot","proof"};
    if(!lampServer.fieldsAllowed(fields,7)){lampServer.send(400,"text/plain","Invalid rollout fields.");return;}
    const auto reply=LampRollout::request(lampServer.arg("action"),lampServer.arg("manifest"),lampServer.arg("command"),lampServer.arg("ticket"),lampServer.arg("target"),lampServer.arg("targetBoot"),lampServer.arg("proof"));lampServer.send(reply.status,"application/json",reply.body);
  });
  lampServer.on("/api/effects/schema",HTTP_POST,+[](){
    if(!authorizedLampRequest(true))return;uint32_t offset=0,count=0;
    const String kind=lampServer.arg("kind");const char* const fields[]={"kind","offset","count"};
    if(!lampServer.fieldsAllowed(fields,3)||(kind!="effects"&&kind!="scenes")||!readNumber("offset",0,46,offset)||!readNumber("count",1,4,count)){lampServer.send(400,"text/plain","Invalid schema page.");return;}
    if(offset>=(kind=="scenes"?33:lampAvailableEffectCount())){lampServer.send(400,"application/json","{\"error\":\"page-unavailable\"}");return;}
    String page=lampEffectSchemaPage(offset,count,kind=="scenes");
    if(page.isEmpty())lampServer.send(503,"text/plain","Schema response memory unavailable. Nothing changed.");
    else lampServer.send(200,"application/json",std::move(page));
  });
  lampServer.on("/api/sync/page",HTTP_POST,+[](){
    if(!authorizedLampRequest(true))return;uint32_t cursor=0;const char* const fields[]={"cursor"};
    if(!lampServer.fieldsAllowed(fields,1)||!readNumber("cursor",0,30,cursor)){lampServer.send(400,"text/plain","Invalid group presence cursor.");return;}
    lampServer.send(200,"application/json",lampSyncJson(cursor));
  });
  lampServer.setControlRead(LampControlEndpoint::Sync, +[](){
    if(!authorizedLampRequest(false))return;
    lampServer.send(200,"application/json",lampSyncJson());
  });
  lampServer.on("/api/factory-reset",HTTP_POST,+[](){
    if(!authorizedLampRequest(true))return;
    if(lampServer.arg("confirm")!="RESET"){lampServer.send(400,"text/plain","Confirm factory reset first.");return;}
    const bool ok=requestLampFactoryReset();
    lampServer.send(ok?200:409,"text/plain",ok?"Factory reset scheduled. Lamp restarting; pair it again afterward.":"Factory reset could not start. Wait for firmware updates to finish and retry.");
  });
  lampServer.on("/api/diagnostics", HTTP_GET, sendLampDiagnostics);
  lampServer.on("/api/sync", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources()){lampServer.send(409,"text/plain","Wait for the update to finish.");return;}
    const char* const fields[]={"role","leader","key","protocol","action","expectedIncarnation"};
    if(!lampServer.fieldsAllowed(fields,6)){lampServer.send(400,"text/plain","Invalid group fields.");return;}
    const String expectedIncarnation=lampServer.arg("expectedIncarnation");
    if(lampServer.hasArg("expectedIncarnation")){
      bool valid=expectedIncarnation.length()==32;for(unsigned i=0;valid&&i<32;++i){const char c=expectedIncarnation[i];valid=(c>='0'&&c<='9')||(c>='a'&&c<='f');}
      if(!valid){lampServer.send(400,"text/plain","Invalid group identity fence.");return;}
      if(expectedIncarnation!=lampSyncIncarnation()){lampServer.send(409,"text/plain","This group changed. Refresh its membership before trying again.");return;}
    }
    if(lampServer.arg("action")=="pause"||lampServer.arg("action")=="resume"){const bool pause=lampServer.arg("action")=="pause",ok=configureLampSyncPause(pause);lampServer.send(ok?200:503,"text/plain",ok?(pause?"Group paused on this lamp.":"Reconnecting to the coordinator."):"Group participation could not be saved. Reconcile before retrying.");return;}
    uint32_t role,protocol=2;
    if(!readNumber("role",0,2,role)||(lampServer.hasArg("protocol")&&!readNumber("protocol",2,3,protocol))){lampServer.send(400,"text/plain","Invalid group role or protocol.");return;}
    if(!configureLampSync(role,lampServer.arg("leader"),lampServer.arg("key"),protocol,expectedIncarnation)){lampServer.send(expectedIncarnation.length()?409:400,"text/plain","Group changed, code is incompatible, or settings could not be saved. Refresh before trying again.");return;}
    lampServer.send(200,"text/plain",role?"Group settings saved.":"Left the group. Local settings restored.");
  });
  lampServer.on("/api/sync/scene", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources()){lampServer.send(409,"text/plain","Wait for the update to finish.");return;}
    uint32_t scene,speed,intensity,r,g,b,r2,g2,b2;
    if(!readNumber("scene",0,LampSyncWire::SceneCount,scene)||!readNumber("speed",1,100,speed)||!readNumber("intensity",0,100,intensity)||
       !readNumber("r",0,255,r)||!readNumber("g",0,255,g)||!readNumber("b",0,255,b)||
       !readNumber("r2",0,255,r2)||!readNumber("g2",0,255,g2)||!readNumber("b2",0,255,b2)){lampServer.send(400,"text/plain","Invalid scene settings.");return;}
    const uint8_t primary[]={uint8_t(r),uint8_t(g),uint8_t(b)},secondary[]={uint8_t(r2),uint8_t(g2),uint8_t(b2)};
    const bool ok=configureLampScene(scene,speed,intensity,primary,secondary);
    lampServer.send(ok?200:409,"text/plain",ok?"Group scene saved.":"Select the coordinator, check its microphone, and try again.");
  });
  lampServer.on("/api/sync/order", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources()){lampServer.send(409,"text/plain","Wait for the update to finish.");return;}
    const bool ok=configureLampOrder(lampServer.arg("order"));
    lampServer.send(ok?200:409,"text/plain",ok?"Lamp order saved.":"Order changed or could not be saved. Refresh and try again.");
  });
  lampServer.on("/api/sync/invite", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    const String invite=lampSyncInvite();
    lampServer.send(invite.length()?200:409,"text/plain",invite.length()?invite:"Create a group on this lamp first.");
  });
  lampServer.on("/api/calibration", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources()){lampServer.send(409,"text/plain","Wait for the update to finish.");return;}
    const String action=lampServer.arg("action"),kind=lampServer.arg("kind");bool ok=false;
    const bool center=kind=="center";
    if(!kind.isEmpty()&&kind!="center"&&kind!="leds"){lampServer.send(400,"text/plain","Choose LED setup or center adjustment.");return;}
    if(action=="start")ok=center?beginLampCenterCalibration():beginLampCalibration();
    else if(lampCalibrationActive()&&center==lampCalibrationCenter()) {
      if(action=="move") {uint32_t position;if(readNumber("position",1,lampCalibrationMaximum(),position)){moveLampCalibration(position);ok=true;}}
      else if(action=="save" || action=="cancel")ok=finishLampCalibration(action=="save");
    }
    if(center){lampServer.send(ok?200:409,"text/plain",ok?(action=="save"?"Center saved. Normal lighting restored.":action=="cancel"?"Adjustment canceled. Previous center kept.":"Move the blinking white light with the knob. Click to save; ten seconds without input cancels."):"Could not adjust the center. Finish any other setup or retry saving.");return;}
    lampServer.send(ok?200:409,"text/plain",ok?(action=="save"?"LED count saved. Restarting lamp…":action=="cancel"?"Setup canceled. Previous LED count kept.":"Move the teal light to the last LED. Click the knob to save; double-click to cancel."):"Could not complete setup. Leave any lamp group before starting; retry if saving failed.");
  });
  lampServer.on("/api/rotation", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources() || lampCalibrationActive()){lampServer.send(409,"text/plain","Finish setup or updating first.");return;}
    uint32_t enabled,random,category,seconds;
    if(!readNumber("enabled",0,1,enabled)||!readNumber("random",0,1,random)||!readNumber("category",0,2,category)||!readNumber("seconds",5,86400,seconds)){lampServer.send(400,"text/plain","Choose an interval from 5 seconds to 24 hours.");return;}
    LampRotation next;next.enabled=enabled;next.random=random;next.category=category;next.seconds=seconds;
    const bool ok=saveLampRotation(next);
    lampServer.send(ok?200:409,"text/plain",ok?"Effect rotation saved.":"Use an independent lamp or the group controller in Mirror effects. Audio-only needs a microphone.");
  });
  lampServer.on("/api/geometry", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if(lampStyleUsesWholeStrip()){lampServer.send(409,"text/plain","Sonata uses one continuous strip; no center adjustment is needed.");return;}
    if (lampUpdateOwnsResources()) { lampServer.send(409,"text/plain","Wait for the update to finish."); return; }
    if(lampServer.hasArg("pathVersion")||lampServer.hasArg("path")) {
      const char* const fields[]={"pathVersion","path"};uint32_t version,path;
      if(!lampServer.fieldsAllowed(fields,2)||!readNumber("pathVersion",1,1,version)||!readNumber("path",0,1,path)){
        lampServer.send(400,"text/plain","Choose one supported animation path. Save the center separately.");return;
      }
      if(lampCalibrationActive()||lampFactoryResetPending()){lampServer.send(409,"text/plain","Finish setup first.");return;}
      if(!saveLampMotionPath(path)){lampServer.send(500,"text/plain",lampMotionPathSaveUncertain()?"Animation path save is unconfirmed. Check this lamp's current settings; do not repeat the save.":"Animation path was not saved. Previous settings are kept.");return;}
      memset(splitHeat,0,NUM_LEDS);splitHeat[0]=200;const uint16_t split=lampMotionSplitCount(NUM_LEDS,lampMidpoint);if(split<NUM_LEDS)splitHeat[split]=200;
      lampServer.send(200,"text/plain","Animation path saved. Your center is kept.");return;
    }
    uint32_t midpoint;
    if (!readNumber("midpoint",0,NUM_LEDS-1,midpoint)) {
      lampServer.send(400,"text/plain","Center must be 0 (automatic) or a boundary before the last LED."); return;
    }
    if (!saveLampGeometry(midpoint,NUM_LEDS)) { lampServer.send(500,"text/plain","Could not save center point."); return; }
    memset(splitHeat,0,NUM_LEDS);
    splitHeat[0] = 200;
    const uint16_t split=lampMotionSplitCount(NUM_LEDS,lampMidpoint);if(split<NUM_LEDS)splitHeat[split]=200;
    lampServer.send(200,"text/plain","Center point saved and applied.");
  });
  lampServer.on("/api/fountain-colors", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources() || !lampHasMicrophone()){lampServer.send(409,"text/plain","Enable the microphone and finish updating first.");return;}
    FountainColor colors[3]={{255,65,0},{0,230,130},{75,30,255}};
    if(lampServer.arg("reset")!="1") {
      const char* keys[9]={"r0","g0","b0","r1","g1","b1","r2","g2","b2"};
      uint32_t values[9];
      for(unsigned i=0;i<9;++i)if(!readNumber(keys[i],0,255,values[i])){lampServer.send(400,"text/plain","Invalid Fountain colors.");return;}
      for(unsigned i=0;i<3;++i)colors[i]={uint8_t(values[i*3]),uint8_t(values[i*3+1]),uint8_t(values[i*3+2])};
    }
    if(!saveLampFountainColors(colors)){lampServer.send(500,"text/plain","Could not save Fountain colors.");return;}
    lampServer.send(200,"text/plain","Fountain colors saved and applied.");
  });
  lampServer.on("/api/vu-colors", HTTP_POST, +[]() {
    if(!authorizedLampRequest(true))return;
    if(lampUpdateOwnsResources() || !lampHasMicrophone()){lampServer.send(409,"text/plain","Enable the microphone and finish updating first.");return;}
    VuColor colors[3]={{0,255,0},{255,255,0},{255,0,0}};
    if(lampServer.arg("reset")!="1") {
      const char* keys[9]={"r0","g0","b0","r1","g1","b1","r2","g2","b2"};
      uint32_t values[9];
      for(unsigned i=0;i<9;++i)if(!readNumber(keys[i],0,255,values[i])){lampServer.send(400,"text/plain","Invalid VU colors.");return;}
      for(unsigned i=0;i<3;++i)colors[i]={uint8_t(values[i*3]),uint8_t(values[i*3+1]),uint8_t(values[i*3+2])};
    }
    if(!saveLampVuColors(colors)){lampServer.send(500,"text/plain","Could not save VU colors.");return;}
    lampServer.send(200,"text/plain","VU colors saved and applied.");
  });
  lampServer.on("/api/audio", HTTP_GET, +[]() {
    if (!authorizedLampRequest(false)) return;
    lampServer.send(200, "application/json", lampAudioJson());
  });
  lampServer.on("/api/audio", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (lampUpdateOwnsResources()) { lampServer.send(409,"text/plain","Wait for the update to finish."); return; }
    if(lampServer.hasArg("action")||lampServer.hasArg("useVersion")) {
      const char* const fields[]={"action","useVersion","enabled"};uint32_t version,nextEnabled;
      if(!lampServer.fieldsAllowed(fields,3)||lampServer.arg("action")!="use"||!readNumber("useVersion",1,1,version)||!readNumber("enabled",0,1,nextEnabled)){
        lampServer.send(400,"text/plain","Choose one supported microphone input setting. Save tuning separately.");return;
      }
      if(!lampHasMicrophone()||lampFactoryResetPending()){lampServer.send(409,"text/plain","Use a lamp fitted with a microphone and finish setup first.");return;}
      if(!saveLampMicrophoneEnabled(nextEnabled)){lampServer.send(500,"text/plain",lampAudioSaveUncertain()||!lampMicrophoneEnabledKnown()?"Microphone input save is unconfirmed. Check this lamp's current settings; do not repeat the save.":"Microphone input was not saved. Previous settings are kept.");return;}
      lampServer.send(200,"text/plain",nextEnabled?"Microphone input enabled. Your tuning is kept.":"Microphone input disabled. Your tuning is kept.");return;
    }
    uint32_t enabled, gain, gate, scale = lampAudioScale();
    if (!readNumber("enabled",0,1,enabled) || !readNumber("gain",1,64,gain) || !readNumber("gate",0,1024,gate) || (lampServer.hasArg("scale") && !readNumber("scale",100,400,scale))) {
      lampServer.send(400,"text/plain","Invalid microphone settings."); return;
    }
    if (!saveLampAudioConfiguration(enabled,gain,gate,scale)) { lampServer.send(500,"text/plain","Could not save microphone settings."); return; }
    lampServer.send(200,"text/plain","Microphone settings saved. Restarting; reconnect to refresh effects.");
    restartAt = millis() + 1000;
  });
  lampServer.on("/api/audio/tuning", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (!lampHasMicrophone() || lampUpdateOwnsResources()) { lampServer.send(409,"text/plain","Enable the microphone and finish updating first."); return; }
    uint32_t gain,gate,scale;
    if (!readNumber("gain",1,64,gain) || !readNumber("gate",0,1024,gate) || !readNumber("scale",100,400,scale)) {
      lampServer.send(400,"text/plain","Invalid audio tuning values."); return;
    }
    if (!tuneLampAudio(gain,gate,scale)) { lampServer.send(500,"text/plain","Could not apply audio tuning. Try again."); return; }
    lampServer.send(200,"text/plain","Audio tuning saved for all audio effects.");
  });
  lampServer.on("/api/audio/test", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (!lampHasMicrophone() || !lampMicrophoneEnabled() || lampUpdateOwnsResources()) {
      lampServer.send(409,"text/plain","Enable the installed microphone and finish updating first."); return;
    }
    diagnoseLampAudio(); lampServer.send(200,"text/plain","Listening for 10 seconds.");
  });
  lampServer.on("/api/style", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if(lampStyleLocked()){lampServer.send(409,"text/plain","Lamp design is factory set. USB service is required to change it.");return;}
    if (lampUpdateOwnsResources() || otaActive || lampCalibrationActive() || lampWifiSetupBusy() || lampFactoryResetPending()) {
      lampServer.send(409,"text/plain","Finish setup or updating before changing lamp design."); return;
    }
    uint32_t style;
    if (!readNumber("style",0,LAMP_PHYSICAL_STYLE_MAX,style)) {
      lampServer.send(400,"text/plain","Choose a supported lamp design."); return;
    }
    if (!configureLampStyle(static_cast<uint8_t>(style))) {
      lampServer.send(500,"text/plain","Could not save lamp design."); return;
    }
    lampServer.send(200,"application/json",lampStyleJson());
  });
  lampServer.on("/api/name", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (lampIsUpdating()) { lampServer.send(409,"text/plain","Wait for the update to finish."); return; }
    String name = lampServer.arg("name"); name.trim();
    bool valid = !name.isEmpty() && name.length() <= 48;
    for (size_t i=0;i<name.length();++i) if (static_cast<uint8_t>(name[i])<32) valid=false;
    if (!valid) { lampServer.send(400,"text/plain","Use a name of 1 to 48 UTF-8 bytes."); return; }
    Preferences prefs;
    bool saved = prefs.begin("coollamp",false);
    if (saved) { saved=prefs.putString("name",name)>0; prefs.end(); }
    if (!saved) { lampServer.send(500,"text/plain","Could not save lamp name."); return; }
    lampName=name;
    if (mdnsStarted) MDNS.addServiceTxt("coollamp","tcp","name",lampName);
    lampServer.send(200,"text/plain","Lamp name saved.");
  });
  lampServer.on("/api/identify", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (lampIsUpdating() || lampPairingOpen() || lampSetupPulse()) { lampServer.send(409,"text/plain","Finish setup or updating before identifying the lamp."); return; }
    identifyUntil=millis()+2400;
    lampServer.send(200,"text/plain","Lamp is flashing white.");
  });
  lampServer.on("/api/scan", HTTP_POST, startLampScan);
  lampServer.on("/api/scan", HTTP_GET, +[]() {
    if (!authorizedLampRequest(false)) return;
    ++scanPolls;
    lampServer.send(200, "application/json", scanResults);
  });
  lampServer.on("/api/config", HTTP_POST, saveLampConfiguration);
  lampServer.on("/api/effects", HTTP_GET, +[]() {
    if (!authorizedLampRequest(false)) return;
    const uint8_t available=lampAvailableEffectCount();
    String catalog=lampJsonReply([&](LampJsonSink& catalog){catalog.concat('[');bool complete=true;
    static const char* const fields[]={"id","name","category","speed"};
    // A failed jsonText append can leave a valid but shortened name. Compare
    // its bounded JSON string against the canonical catalog without allocating.
    const auto nameMatches=[](LampHttpJson::Member value,const char* expected){
      if(!value||value.length<2||value.bytes[0]!='"'||value.bytes[value.length-1]!='"')return false;
      const char* at=value.bytes+1;const char* end=value.bytes+value.length-1;
      const char* hex="0123456789abcdef";
      for(const uint8_t* text=reinterpret_cast<const uint8_t*>(expected);*text;++text){
        const uint8_t c=*text;char encoded[6];size_t n=1;encoded[0]=char(c);
        if(c=='"'||c=='\\'){
          encoded[0]='\\';encoded[1]=char(c);n=2;
        }else if(c<32){encoded[0]='\\';encoded[1]='u';encoded[2]=encoded[3]='0';encoded[4]=hex[c>>4];encoded[5]=hex[c&15];n=6;}
        if(size_t(end-at)<n||memcmp(at,encoded,n))return false;at+=n;
      }return at==end;
    };
    for(uint16_t index=1;complete&&index<=available;++index){
      const uint8_t mode=uint8_t(index);const String entry=lampEffectCatalogEntry(mode);
      if(!LampHttpJson::requiredKeys(entry.c_str(),entry.length(),fields,4)){complete=false;break;}
      const auto id=LampHttpJson::Check(entry.c_str(),entry.length()).member("id");
      char expected[3]={char('0'+mode/100),char('0'+(mode/10)%10),char('0'+mode%10)};
      const size_t digits=mode<10?1:mode<100?2:3;
      const auto name=LampHttpJson::Check(entry.c_str(),entry.length()).member("name");
      if(id.length!=digits||memcmp(id.bytes,expected+3-digits,digits)||!nameMatches(name,LampEffects::name(mode))){complete=false;break;}
      if(mode>1)complete=catalog.concat(',');
      if(complete)complete=catalog.concat(entry);
    }
    if(complete)complete=catalog.concat(']');
    if(!complete)catalog.fail();
    });
    size_t count=0;
    if(catalog.isEmpty()||!LampHttpJson::arrayCount(catalog.c_str(),catalog.length(),count)||count!=available){
      lampServer.send(503,"text/plain","Effect catalog incomplete. Nothing changed.");return;
    }
    lampServer.send(200, "application/json", std::move(catalog));
  });
  lampServer.on("/api/firmware", HTTP_GET, +[]() {
    if (!authorizedLampRequest(false)) return;
    lampServer.send(200,"application/json",lampUpdateJson(!strcmp(lampServer.argView("updateJobContract"),"2")));
  });
  lampServer.on("/api/firmware/job", HTTP_ANY, serveLampUpdateJob);
  lampServer.on("/api/firmware/check", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    const bool ok = requestLampUpdateCheck();
    lampServer.send(ok ? 202 : 409, "text/plain", ok ? "Checking for firmware updates…" : "Updater busy or starting. Try again shortly.");
  });
  lampServer.on("/api/firmware/install", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    const bool ok = requestLampUpdateInstall();
    lampServer.send(ok ? 202 : 409, "text/plain", ok ? "Installing update. The lamp will restart when verified." : "No update available, or updater busy. Check again shortly.");
  });
  lampServer.on("/api/firmware/automatic", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    uint32_t enabled;
    if (!readNumber("enabled", 0, 1, enabled)) { lampServer.send(400, "text/plain", "Invalid setting."); return; }
    const bool ok = !otaActive && setLampAutoUpdate(enabled);
    lampServer.send(ok ? 200 : 409, "text/plain", ok ? "Automatic update setting saved." : "Could not save while updater is busy. Try again shortly.");
  });
  lampServer.on("/api/effect-options", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (lampIsUpdating()) { lampServer.send(409,"text/plain","Wait for the update to finish."); return; }
    uint32_t mode,speed,intensity,dual,r,g,b;
    if (!readNumber("mode",1,lampAvailableEffectCount(),mode)||!readNumber("speed",1,100,speed)||!readNumber("intensity",0,100,intensity)||!readNumber("dual",0,1,dual)||!readNumber("r",0,255,r)||!readNumber("g",0,255,g)||!readNumber("b",0,255,b)) { lampServer.send(400,"text/plain","Invalid effect options."); return; }
    setLampEffectOptions(mode,{uint8_t(speed),uint8_t(intensity),uint8_t(dual),uint8_t(r),uint8_t(g),uint8_t(b)});
    lampServer.send(200,"text/plain","Effect options applied. Save settings to remember them.");
  });
  lampServer.on("/api/color", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (otaActive || lampRemoteUpdateBusy()) { lampServer.send(409, "text/plain", "Wait for the firmware upload to finish."); return; }
    uint32_t mode, r, g, b;
    if (!readNumber("mode", 1, lampAvailableEffectCount(), mode)) { lampServer.send(400, "text/plain", "Invalid effect."); return; }
    if (lampServer.arg("reset") == "1") resetLampColor(mode);
    else {
      if (!readNumber("r", 0, 255, r) || !readNumber("g", 0, 255, g) || !readNumber("b", 0, 255, b)) {
        lampServer.send(400, "text/plain", "Invalid RGB color."); return;
      }
      setLampColor(mode, r, g, b);
    }
    setLampControl(mode, Brightness, PowerOn);
    lampServer.send(200, "text/plain", "Color applied. Save settings to keep it after restart.");
  });
  lampServer.on("/api/bluetooth", HTTP_GET, +[]() {
    if (!authorizedLampRequest(false)) return;
    lampServer.send(200, "application/json", lampBluetoothStatusJson());
  });
  lampServer.on("/api/bluetooth/forget", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (!lampPairingOpen() || otaActive) { lampServer.send(409, "text/plain", "Hold the knob for six seconds to open pairing first; wait for any update to finish."); return; }
    const bool forgotten=forgetLampPhones();
    lampServer.send(forgotten?200:500, "text/plain", forgotten?"Saved phones removed. Forget CoolLamp in your phone's Bluetooth settings before pairing again.":"Phone removal was incomplete or bond storage could not be verified. Reconcile before retrying.");
  });
  lampServer.on("/api/defaults", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (otaActive || lampRemoteUpdateBusy()) { lampServer.send(409, "text/plain", "Wait for the firmware upload to finish."); return; }
    if(Mode>LAMP_EFFECT_COUNT){lampServer.send(409,"text/plain","Choose another startup effect. Nothing saved.");return;}
    const bool saved = saveLampDefaults();
    lampServer.send(saved ? 200 : 500, "text/plain", saved ? "Startup effect and brightness saved." : "Could not save defaults.");
  });
  lampServer.on("/api/preview", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (otaActive || lampRemoteUpdateBusy()) { lampServer.send(409, "text/plain", "Wait for the firmware upload to finish."); return; }
    uint32_t mode, brightness;
    if (!readNumber("mode", 1, lampAvailableEffectCount(), mode) || !readNumber("brightness", 1, 255, brightness)) { lampServer.send(400, "text/plain", "Invalid effect or brightness."); return; }
    if(!setLampControl(mode, brightness, lampServer.arg("keepPower") == "1" ? PowerOn : true)){lampServer.send(409,"text/plain","Invalid effect or brightness.");return;}
    lampServer.send(200, "text/plain", "Preview applied. Save settings to keep it after restart.");
  });
  lampServer.on("/api/power", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    if (otaActive || lampRemoteUpdateBusy()) { lampServer.send(409, "text/plain", "Wait for the firmware upload to finish."); return; }
    uint32_t on;
    if (!readNumber("on", 0, 1, on)) { lampServer.send(400, "text/plain", "Invalid power value."); return; }
    if(!setLampControl(Mode, Brightness, on)){lampServer.send(409,"text/plain","Invalid power value.");return;}lampShowFrame(PowerOn?LampRuntimeMetrics::FrameKind::Control:LampRuntimeMetrics::FrameKind::Off);
    lampServer.send(200, "text/plain", PowerOn ? "Light on." : "Light off.");
  });
  lampServer.on("/api/mesh/status", HTTP_GET, +[](){
    if(!authorizedLampRequest(false))return;lampServer.send(200,"application/json",LampMeshAdapter::statusJson());
  });
  lampServer.on("/api/mesh/request", HTTP_POST, +[](){
    if(!authorizedLampRequest(true))return;
    const auto reply=LampMeshAdapter::request(lampServer.arg("target"),lampServer.arg("requestId"),lampServer.arg("endpoint"),lampServer.arg("method"),lampServer.arg("body"),lampServer.controlConfidential());lampServer.send(reply.status,"application/json",reply.body);
  });
  // This POST only reads a retained result; it never dispatches the command.
  lampServer.on("/api/mesh/result", HTTP_POST, +[](){
    if(!authorizedLampRequest(true))return;
    const auto reply=LampMeshAdapter::result(lampServer.arg("target"),lampServer.arg("requestId"),lampServer.arg("offset"),lampServer.controlConfidential());lampServer.send(reply.status,"application/json",reply.body);
  });
  lampServer.on("/api/mesh/new", HTTP_GET, +[](){
    if(!authorizedLampRequest(false))return;lampServer.send(200,"application/json",LampCommission::candidatesJson());
  });
  lampServer.on("/api/mesh/enroll/start", HTTP_POST, +[](){
    if(!authorizedLampRequest(true))return;uint32_t comparison=1;if(lampServer.hasArg("comparisonVersion")&&!readNumber("comparisonVersion",1,2,comparison)){lampServer.send(400,"text/plain","Invalid comparison version.");return;}const auto reply=LampCommission::start(lampServer.arg("target"),lampServer.arg("requestId"),lampServer.arg("broker"),comparison);lampServer.send(reply.status,"application/json",reply.body);
  });
  lampServer.on("/api/mesh/enroll/status", HTTP_POST, +[](){
    if(!authorizedLampRequest(true))return;const auto reply=LampCommission::status(lampServer.arg("target"),lampServer.arg("requestId"),lampServer.arg("broker"));lampServer.send(reply.status,"application/json",reply.body);
  });
  lampServer.on("/api/mesh/enroll/cancel", HTTP_POST, +[](){
    if(!authorizedLampRequest(true))return;const auto reply=LampCommission::cancel(lampServer.arg("target"),lampServer.arg("requestId"),lampServer.arg("broker"));lampServer.send(reply.status,"application/json",reply.body);
  });
  lampServer.on("/update", HTTP_POST, +[]() {
    if (!authorizedLampRequest(true)) return;
    const bool committed=otaComplete&&!browserUploadReplyRejected;
    lampServer.send(committed ? 200 : 400, "text/plain", otaMessage);
    if (committed) restartAt = millis() + 1200;
  }, receiveLampUpdate);
  lampServer.on("/api/firmware/upload/prepare",HTTP_POST,prepareLampBrowserUpload);
  lampServer.on("/api/firmware/upload/status",HTTP_GET,sendLampBrowserUploadStatus);
  lampServer.onNotFound(+[]() { lampServer.send(404, "text/plain", "Not found."); });
  WiFi.persistent(false);
  // The lamp is mains-powered; keep reception responsive for phone controls
  // and group discovery rather than waiting for the router's DTIM interval.
  WiFi.setSleep(false);
  WiFi.setHostname(lampHost.c_str());
  if (lampSettings.ssid[0]) {
    WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(true);
    applyLampWifiPowerProfile();
    WiFi.begin(lampSettings.ssid, lampSettings.wifiPassword);
  } else { WiFi.mode(WIFI_STA); applyLampWifiPowerProfile(); }
  beginLampBluetooth(lampAPName);
}

void toggleLampSetup()
{
  if (setupAP) {
    WiFi.softAPdisconnect(true); setupAP = false;
    WiFi.mode(WIFI_STA);
  } else {
    // Scanning needs STA even before home Wi-Fi credentials have been saved.
    // Enable it before clients join, rather than changing mode mid-request.
    WiFi.mode(WIFI_AP_STA);
    setupAP = WiFi.softAP(lampAPName.c_str(), lampSettings.adminPassword);
    lastAPStartOK = setupAP;
    apLastActivity = millis();
  }
  setupPulseStart = millis(); setupPulseActive = setupAP;
}

void cancelLampSetupPulse() { setupPulseActive = false; }

bool lampSetupPulse()
{
  if (setupPulseActive && millis() - setupPulseStart >= 3000) setupPulseActive = false;
  return setupPulseActive;
}

bool lampIsUpdating() {
  const auto state = getLampUpdateStatus();
  return otaActive || state.phase == UPDATE_DOWNLOADING || state.phase == UPDATE_RESTARTING;
}

size_t buildLampRuntimeDiagnostic(char* output,size_t capacity){
  LampRuntimeDiagnostic::Input input;
  char identity[13];
  strlcpy(identity,lampIdentityText(),sizeof(identity));
  input.identity=identity;input.version=LAMP_FIRMWARE_VERSION;
  input.uptime=millis();input.freeHeap=ESP.getFreeHeap();input.minHeap=ESP.getMinFreeHeap();input.largestBlock=ESP.getMaxAllocHeap();
  input.loopStack=uxTaskGetStackHighWaterMark(nullptr);input.closeStack=lampServer.closeTaskStackMinimumBytes();
  const auto cleanup=LampHttpSocketCleanup::metrics();
  input.closeQueued=cleanup.queued;input.closeAttempts=cleanup.closeAttempts;input.closeFailures=cleanup.closeFailures;
  input.closeAborts=cleanup.aborts;input.closePending=cleanup.pendingOwned;input.closeMaxOwnedMs=cleanup.maxOwnedMs;
  input.frames=lampRenderedFrames;input.maxRender=lampMaxRenderUs;input.mode=Mode;input.brightness=Brightness;input.leds=NUM_LEDS;input.midpoint=lampMidpoint;input.power=PowerOn;
  const auto update=getLampUpdateStatus();input.updatePhase=update.phase;input.updateError=update.error;input.automatic=update.automatic;input.healthy=lampBootHealthy();
  input.connected=WiFi.status()==WL_CONNECTED;input.channel=WiFi.channel();input.scanning=scanActive;input.style=lampStyleCode();
  const auto address=WiFi.localIP();for(unsigned i=0;i<4;++i)input.address[i]=address[i];
  return LampRuntimeDiagnostic::serialize(output,capacity,input,getLampRuntimeMetrics(),lampServer.metrics());
}

// USB-only recovery/diagnostics. No credentials are included in replies.
void serviceLampUSB()
{
  static bool statusPending = false;
  static bool audioPending = false;
  static bool scanPending = false;
  static bool wifiSetupPending = false;
  static bool centerPending = false;
  static bool bluetoothPending = false;
  static bool diagnosticsPending = false;
  static bool runtimePending = false;
  static char runtimeReply[LampRuntimeDiagnostic::Capacity];
  static size_t runtimeLength=0,runtimeSent=0;
  static String audioReply;
  static size_t audioSent = 0;
  static uint32_t replyStartedAt=0,replyProgressAt=0,resyncAttemptAt=0;
  static bool resyncPending=false,resyncAttempted=false;
  static uint8_t nextReplyKind=0;
  // A continuously writing USB peer must still yield to rendering and radio service.
  constexpr size_t UsbCommandsPerTurn = 32;
  constexpr size_t UsbReplyBytesPerTurn=64;
  constexpr uint32_t UsbReplyLifetimeMs=5000,UsbReplyIdleMs=1500,UsbResyncRetryMs=100;
  const uint32_t now=millis();
  for (size_t commands = 0; commands < UsbCommandsPerTurn && Serial.available(); ++commands) {
    const char command = Serial.read();
    if (command == '?') statusPending = true;
    if (command == 'w') scanPending = true;
    if (command == 'b') {
      const uint8_t scan[4] = {1, 1, WifiSetupWire::CONTROL, 1}; String response;
      lampWifiSetupCommand(scan, sizeof(scan), 0, response); wifiSetupPending = true;
    }
    if (command == 'p') wifiSetupPending = true;
    if (command == 'q') bluetoothPending = true;
    if (command == 'd') diagnosticsPending = true;
    if (command == 'r') runtimePending = true;
    if (command == 'c') { beginLampCenterCalibration(); centerPending = true; }
    if (command == 'j') centerPending = true;
    if (command == 's' && setupAP && !otaActive && !lampRemoteUpdateBusy()) {
      beginLampScan(); scanPending = true;
    }
    if (command == 'a' && !otaActive) { toggleLampSetup(); statusPending = true; }
    if (command == 't' && !lampUpdateOwnsResources()) { diagnoseLampAudio(); audioPending = true; }
    if (command == 'u') audioPending = true;
    if (!lampUpdateOwnsResources()) {
        // USB bench selectors; ordinary knob/app behavior and startup stay intact.
        if(command>='E'&&command<='I')setLampControl(MODE_EDISON_FILAMENT+command-'E',Brightness,true);
      if (command == '+' || command == '-') { adjustLampAudioGain(command == '+'); audioPending = true; }
      if (command >= '1' && command <= '5') setLampControl(MODE_SPECTRUM_RISE + command - '1', Brightness, true);
      if (command == '6') setLampControl(MODE_VU_METER, Brightness, true);
      if (command == 'g') setLampControl(MODE_SOUND_GLOW, Brightness, true);
      if (command == 'v') setLampControl(MODE_SOUND_METER, Brightness, true);
      if (command == 'f') setLampControl(MODE_FIRE, Brightness, PowerOn);
    }
    // USB factory provisioning, persistent across ordinary OTA. Never erase NVS.
    if ((command == 'm' || command == 'n') && !lampUpdateOwnsResources()) {
      if (saveLampAudioConfiguration(command == 'm', 8, 8)) restartAt = millis() + 1000;
    }
  }
  if ((!audioReply.isEmpty() || runtimeLength) &&
      (uint32_t(now-replyStartedAt)>=UsbReplyLifetimeMs || uint32_t(now-replyProgressAt)>=UsbReplyIdleMs)) {
    // Enqueue progress is not host delivery. Abandon the owned remainder;
    // never replay it or splice a fresh reply onto its unterminated line.
    audioReply=static_cast<const char*>(nullptr);audioSent=0;
    runtimeLength=runtimeSent=0;runtimeReply[0]=0;
    resyncPending=true;resyncAttempted=false;
  }
  if(resyncPending){
    const int room=Serial.availableForWrite();
    if(room>0 || !resyncAttempted || uint32_t(now-resyncAttemptAt)>=UsbResyncRetryMs){
      resyncAttempted=true;resyncAttemptAt=now;
      const uint8_t newline='\n';
      // Setup pins HWCDC tx timeout to zero. This one-byte attempt reaches
      // its bounded recovery kick even with no reported TX-ring room. Only
      // a separator may enter the disconnected core's FIFO-replacement path.
      Serial.setTxTimeoutMs(0);
      if(Serial.write(&newline,1)==1)resyncPending=false;
    }
    return;
  }
  if(audioReply.isEmpty() && !runtimeLength){
    bool* pending[]={&wifiSetupPending,&bluetoothPending,&runtimePending,&diagnosticsPending,
                     &centerPending,&audioPending,&statusPending,&scanPending};
    for(uint8_t offset=0;offset<8;++offset){
      const uint8_t kind=(nextReplyKind+offset)%8;
      if(!*pending[kind])continue;
      *pending[kind]=false;nextReplyKind=(kind+1)%8;
      switch(kind){
        case 0:audioReply=lampWifiSetupJson()+"\n";break;
        case 1:audioReply=lampBluetoothStatusJson()+"\n";break;
        case 2:
          runtimeLength=buildLampRuntimeDiagnostic(runtimeReply,sizeof(runtimeReply));
          if(!runtimeLength){const char failure[]="{\"diagnosticsVersion\":2,\"error\":\"Runtime snapshot unavailable\"}\n";memcpy(runtimeReply,failure,sizeof(failure));runtimeLength=sizeof(failure)-1;}
          break;
        case 3:
          audioReply=lampDiagnosticsJson();
          if(audioReply.isEmpty())audioReply="{\"diagnosticsVersion\":1,\"error\":\"Diagnostic response memory unavailable\"}";
          audioReply+="\n";break;
        case 4:audioReply=lampCenterCalibrationJson()+"\n";break;
        case 5:audioReply=lampAudioJson()+"\n";break;
        case 6:
          audioReply="reset="+String(static_cast<int>(esp_reset_reason()))+" uptime="+String(millis());
          audioReply+=" ap="+String(setupAP)+" apOK="+String(lastAPStartOK)+" mode="+String(static_cast<int>(WiFi.getMode()));
          audioReply+=" ssid="+lampAPName+" ip="+WiFi.softAPIP().toString()+" heap="+String(ESP.getFreeHeap())+"\n";break;
        case 7:
          // No SSIDs, passwords or tokens in USB scan diagnostics.
          audioReply="scan="+String(scanCount)+" active="+String(scanActive);
          audioReply+=" ms="+String(scanActive?millis()-scanStartedAt:scanDuration);
          audioReply+=" polls="+String(scanPolls)+" clients="+String(WiFi.softAPgetStationNum())+"\n";break;
      }
      audioSent=runtimeSent=0;replyStartedAt=replyProgressAt=now;
      break;
    }
  }
  const bool runtime=runtimeLength!=0;
  const size_t length=runtime?runtimeLength:audioReply.length();
  size_t& sent=runtime?runtimeSent:audioSent;
  if(!length)return;
  const int room=Serial.availableForWrite();
  if(room<=0)return;
  const size_t count=min(UsbReplyBytesPerTurn,min(static_cast<size_t>(room),length-sent));
  const auto* bytes=reinterpret_cast<const uint8_t*>(runtime?runtimeReply:audioReply.c_str());
  const size_t written=min(count,Serial.write(bytes+sent,count));
  sent+=written;if(written)replyProgressAt=now;
  if(sent==length){
    // nullptr releases WString backing capacity; empty assignment retains it.
    audioReply=static_cast<const char*>(nullptr);audioSent=0;
    runtimeLength=runtimeSent=0;runtimeReply[0]=0;
  }
}

bool serviceLampOfflineWifi(uint32_t now) {
  static LampWifiRecoveryPolicy policy;
  wifi_ap_record_t accessPoint{};
  const bool associated=WiFi.status()==WL_CONNECTED || esp_wifi_sta_get_ap_info(&accessPoint)==ESP_OK;
  const bool groupIntent=lampSyncRole()>0 && !(lampSyncRole()==2&&lampSyncPaused());
  const bool intent=lampSettings.ssid[0] && (groupIntent||LampMeshAdapter::enabled());
  const bool busy=setupAP || scanActive || LampCommission::working() || lampWifiSetupBusy() || lampUpdateOwnsResources() || lampFactoryResetPending() || lampPairingOpen();
  const auto action=policy.tick(now,intent,associated,busy,WiFi.getAutoReconnect());
  if(action==LampWifiRecoveryPolicy::Suspend){WiFi.setAutoReconnect(false);WiFi.disconnect(false,false);}
  else if(action==LampWifiRecoveryPolicy::Restore){
    WiFi.setAutoReconnect(true);
    // The core setter only changes a flag. A deliberate offline disconnect
    // needs an explicit retry when grouping ends, without disturbing DHCP.
    if(!associated&&lampSettings.ssid[0])WiFi.reconnect();
  }
  else if(action==LampWifiRecoveryPolicy::Probe){if(!WiFi.reconnect())policy.failed(now);}
  else if(action==LampWifiRecoveryPolicy::AbortProbe)WiFi.disconnect(false,false);
  return policy.probing()&&!associated;
}

// Freeze only unassociated Wi-Fi retries during a Bluetooth image transfer.
// These are transient core flags; saved credentials and Wi-Fi mode stay intact.
bool bluetoothUpdateWifiHeld=false,bluetoothUpdateWifiAutomatic=false;
bool beginLampBluetoothUpdateRadio() {
  if(scanActive)return false;
  if(bluetoothUpdateWifiHeld)return true;
  wifi_ap_record_t accessPoint{};
  if(WiFi.status()==WL_CONNECTED||esp_wifi_sta_get_ap_info(&accessPoint)==ESP_OK)return true;
  bluetoothUpdateWifiHeld=true;bluetoothUpdateWifiAutomatic=WiFi.getAutoReconnect();
  WiFi.setAutoReconnect(false);WiFi.disconnect(false,false);
  return true;
}
void finishLampBluetoothUpdateRadio(bool restarting) {
  if(!bluetoothUpdateWifiHeld||restarting)return;
  bluetoothUpdateWifiHeld=false;WiFi.setAutoReconnect(bluetoothUpdateWifiAutomatic);
  if(bluetoothUpdateWifiAutomatic&&lampSettings.ssid[0])WiFi.reconnect();
}

void serviceLampNetwork()
{
  serviceLampUSB();
  serviceLampScan();
  serviceLampWifiSetup();
  const uint32_t now = millis();
  serviceLampBrowserUpload(now);
  if (restartAt && static_cast<int32_t>(now - restartAt) >= 0) ESP.restart();
  if (otaActive && now - otaLastActivity > 30000) failLampUpdate("Upload timed out.");
  // A BLE join keeps credentials provisional until DHCP succeeds. Expiring the
  // hotspot during that attempt would otherwise switch a new lamp's radio OFF.
  if (setupAP && !otaActive && !lampUpdateOwnsResources() && !lampWifiSetupBusy() && !scanActive && now - apLastActivity > 600000) {
    WiFi.softAPdisconnect(true); setupAP = false;
    WiFi.mode(WIFI_STA);
  }
  const bool connected = WiFi.status() == WL_CONNECTED;
  // Keep DHCP's primary resolver. Supply a backup when the router provides none.
  if (connected && WiFi.dnsIP(1) == IPAddress(0, 0, 0, 0)) {
    WiFi.STA.dnsIP(1, IPAddress(1, 1, 1, 1));
  }
  if ((setupAP || connected) && !serverStarted) { lampServer.begin(); serverStarted = true; }
  if (!setupAP && !connected && serverStarted) { lampServer.stop(); serverStarted = false; }
  if (connected && !mdnsStarted) {
    mdnsStarted = MDNS.begin(lampHost.c_str());
    if (mdnsStarted) {
      MDNS.addService("http", "tcp", 80);
      MDNS.addService("coollamp", "tcp", 80);
      MDNS.addServiceTxt("coollamp", "tcp", "id", lampIdentityText());
      MDNS.addServiceTxt("coollamp", "tcp", "name", lampName);
      MDNS.addServiceTxt("coollamp", "tcp", "api", "2");
    }
  }
  if (!connected && mdnsStarted) { MDNS.end(); mdnsStarted = false; }
  lampServer.serviceCleanup();
  const uint32_t acceptedBefore=lampServer.metrics().accepted;
  if (serverStarted) lampServer.handleClient();
  if(lampServer.hasActiveClients()||lampServer.metrics().accepted!=acceptedBefore){lastHttpControlAt=now;haveHttpControlActivity=true;}
  const bool probeScanning=serviceLampOfflineWifi(now);
  serviceLampSync(lampName, (lampUpdateOwnsResources()&&!LampFirmwareRelay::ownsRadio()) || setupAP || lampPairingOpen() || lampWifiSetupBusy() || lampFactoryResetPending(),scanActive||probeScanning);
}

bool saveLampDefaults()
{
  if(lampSyncFollowing() || Mode>LAMP_EFFECT_COUNT) return false;
  LampSettings next = lampSettings;
  next.brightness = Brightness;
  next.startupMode = Mode;
  if (next.brightness == lampSettings.brightness && next.startupMode == lampSettings.startupMode) return saveLampColors();
  Preferences prefs;
  if (!prefs.begin("coollamp", false)) return false;
  const bool saved = prefs.putBytes("settings", &next, sizeof(next)) == sizeof(next);
  prefs.end();
  if (saved) lampSettings = next;
  return saved && saveLampColors();
}

bool saveLampKnobBrightness()
{
  if(lampSyncFollowing()) return false;
  // Knob brightness edits must not replace the chosen startup effect or Wi-Fi.
  if (lampSettings.brightness == Brightness) return true;
  LampSettings next = lampSettings;
  next.brightness = Brightness;
  Preferences prefs;
  if (!prefs.begin("coollamp", false)) return false;
  const bool saved = prefs.putBytes("settings", &next, sizeof(next)) == sizeof(next);
  prefs.end();
  if (saved) lampSettings = next;
  return saved;
}

// Keep network credentials, startup settings, and power limits unchanged.
bool saveLampLedCount(uint16_t count) {
  if(!count || count>MAX_LED_COUNT)return false;
  LampSettings next=lampSettings;next.ledCount=count;
  Preferences prefs;if(!prefs.begin("coollamp",false))return false;
  const bool ok=prefs.putBytes("settings",&next,sizeof(next))==sizeof(next);prefs.end();
  if(ok){lampSettings=next;restartAt=millis()+1200;}return ok;
}

String lampCenterCalibrationJson(){
  return String("{\"version\":1,\"active\":")+(lampCalibrationCenter()?"true":"false")+
    ",\"position\":"+String(lampCalibrationCenter()?lampCalibrationPosition():lampSplitCount(NUM_LEDS,lampMidpoint))+
    ",\"midpoint\":"+String(lampMidpoint)+",\"leds\":"+String(NUM_LEDS)+"}";
}
