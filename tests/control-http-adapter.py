"""Run the real BLE/HTTP adapter and extracted production handlers together."""
import json
import pathlib
import subprocess
import tempfile
import unittest
from host_compiler import SANITIZERS

ROOT = pathlib.Path(__file__).resolve().parents[1]


def function(source, signature):
    start = source.index(signature)
    cursor = source.index('{', start)
    depth = 0
    quote = None
    while cursor < len(source):
        char = source[cursor]
        if quote:
            if char == '\\':
                cursor += 2
                continue
            if char == quote:
                quote = None
        elif char in '\"\'':
            quote = char
        elif source.startswith('//', cursor):
            cursor = source.index('\n', cursor)
            continue
        elif source.startswith('/*', cursor):
            cursor = source.index('*/', cursor) + 2
            continue
        elif char == '{':
            depth += 1
        elif char == '}':
            depth -= 1
            if not depth:
                return source[start:cursor + 1]
        cursor += 1
    raise ValueError('Unclosed function ' + signature)


def registration(source, route, method='POST'):
    start = source.index('  lampServer.on("' + route + '", HTTP_' + method)
    end = source.index('\n  lampServer.on(', start + 1)
    return source[start:end]


class ControlHttpAdapterTests(unittest.TestCase):
    def test_real_handlers_authentication_configuration_snapshot_and_cleanup(self):
        source = (ROOT/'LampNetwork.ino').read_text()
        sync_source = (ROOT/'LampSync.cpp').read_text()
        effect_names = '\n#include "LampEffectRegistry.h"\n'
        definitions = '\n'.join(function(source, signature) for signature in [
            'String jsonText(', 'bool authorizedLampRequest(', 'bool readNumber(', 'String lampEffectCatalogEntry(',
            'String lampRuntimeTimingJson()', 'String lampDiagnosticsJson()',
            'bool captureLampNetworkText(', 'bool captureLampNetworkAddress(',
            'void sendLampState()', 'LampControlReply lampControlRequest(',
            'String lampControlSnapshotJson()', 'void saveLampConfiguration()', 'bool saveLampDefaults()'])
        definitions=function(source,'struct LampNetworkAddressWriter ')+';\n'+definitions
        definitions='template<class HttpMetrics>\n'+function(source,'void appendLampRuntimeTimingJson(')+'\n'+definitions
        # Keep admission real for the new Sonata preview cases; SDK display
        # and knob side effects are bounded platform fixtures below.
        definitions=function((ROOT/'LampControl.ino').read_text(),'bool setLampControl(')+'\n'+definitions
        audio_source = (ROOT/'LampAudio.cpp').read_text()
        audio_settings = '\n'.join(function(audio_source, signature) for signature in [
            'void flagRecord(',
            'bool matchesRecord(', 'bool persistRecord(',
            'bool lampHasMicrophone()', 'bool lampMicrophoneEnabled()', 'bool lampMicrophoneEnabledKnown()', 'bool lampAudioSaveUncertain()',
            'bool saveLampMicrophoneEnabled(', 'bool saveLampMicrophoneInstalled(', 'bool saveLampAudioConfiguration(', 'uint16_t lampAudioScale()'])
        # Hardware/numeric snapshots are mocked; current serializer logic is real.
        update_source = (ROOT/'LampUpdate.cpp').read_text()
        current_status = '\n'.join(function(update_source, signature) for signature in [
            'String versionText(', 'LampUpdatePolicyJsonSnapshot captureLampUpdatePolicyJson()',
            'void appendLampUpdatePolicyJson(', 'String lampUpdatePolicyJson()', 'LampUpdateJsonSnapshot captureLampUpdateJson(',
            'void appendLampUpdateJson(', 'String lampUpdateJson(bool', 'String lampUpdateJson()'])
        current_status += '\n' + '\n'.join(function(audio_source,signature) for signature in [
            'LampAudioJsonSnapshot captureLampAudioJson()', 'void appendLampAudioJson(', 'String lampAudioJson()'])
        current_status += '\n' + function((ROOT/'UpdateHttp.cpp').read_text(), 'UpdateHttpDiagnosticsSnapshot captureUpdateHttpDiagnostics()')
        current_status += '\n' + function((ROOT/'UpdateHttpDiagnostics.cpp').read_text(), 'void appendUpdateHttpDiagnostics(')
        attempt_source = (ROOT/'LampUpdateAttempt.cpp').read_text()
        attempt_json = '\n'.join(function(attempt_source, signature) for signature in [
            'StatusSnapshot captureStatus(', 'void appendStatus(',
            'String statusJson(const FirmwareManifest& image)'])
        sync_json = '\n'.join(function(sync_source,signature) for signature in [
            'LampSyncJsonSnapshot captureLampSyncJson(',
            'bool appendLampSyncJson(LampJsonSink& s,', 'bool appendLampSyncJson(LampJsonSink& reply,',
            'bool appendLampSyncJson(String&', 'String lampSyncJson('])
        routes = '\n'.join(registration(source, route) for route in ['/api/sync', '/api/sync/scene', '/api/sync/invite', '/api/name', '/api/style', '/api/geometry', '/api/audio', '/api/preview', '/api/power'])
        routes += '\n' + registration(source, '/api/audio', 'GET')
        routes += '\n' + registration(source, '/api/effects', 'GET')
        routes += '\n' + registration(source, '/api/defaults')
        setup = r'''
#include <cassert>
#include <cstring>
#include <fstream>
#include <iostream>
#include <atomic>
#include "LampControlHttpAdapter.h"
#include "LampConfig.h"
#include "LampFactory.h"
#include "LampGeometry.h"
#include "LampStyle.h"
#include "LampEffectSchema.h"
#include "LampAudio.h"
#include "LampNvsBlob.h"
#include "LampUpdate.h"
#include "LampUpdateControlPolicy.h"
#include "LampSyncProtocol.h"
#include "LampEspNow.h"
#include "LampRuntimeMetrics.h"
#include "LampJsonSink.h"
#include "LampModel.h"
#include "Preferences.h"
bool factoryLocked=false,edisonProfile=false;
namespace LampModel {
Record model{};
bool locked(){return factoryLocked;}bool factoryAvailable(){return edisonProfile;}const char* factoryStyle(){return edisonProfile?"edison":"";}
MODEL_JSON
}
LampControlHttpAdapter lampServer(80);
LampRuntimeMetrics::Snapshot diagnosticMetrics;
const LampRuntimeMetrics::Snapshot& getLampRuntimeMetrics(){return diagnosticMetrics;}
LampSettings lampSettings;
const char* lampIdentityText(){return "aabbccddeeff";}
String lampToken="http-session-token-private",lampHost="coollamp-test",lampName="Test lamp";
uint32_t apLastActivity=0,restartAt=0,fakeMillis=1000;uint32_t millis(){return fakeMillis;}
bool following=false,ownsUpdate=false,remoteBusy=false,wifiSetupBusy=false,otaActive=false,mdnsStarted=false,colorsSaved=true;
bool lampSyncFollowing(){return following;}bool lampUpdateOwnsResources(){return ownsUpdate;}
bool lampRemoteUpdateBusy(){return remoteBusy;}bool lampWifiSetupBusy(){return wifiSetupBusy;}
bool lampRolloutPinsMembership(){return false;}
String lampSyncIncarnation(){return "fefefefefefefefefefefefefefefefe";}
bool resetPending=false;bool lampFactoryResetPending(){return resetPending;}
unsigned colorsSaveCalls=0;
bool lampIsUpdating(){return ownsUpdate;}bool saveLampColors(){++colorsSaveCalls;return colorsSaved;}
bool installed=true;uint8_t gain=17;uint16_t gate=23,scale=250;
bool saveUncertain=false,recordReadFailed=false,enabled=true,enabledStored=false,preferenceHealthy=true,captureWanted=false,diagnosticActive=false;
uint32_t diagnosticUntil=0;constexpr const char* UseKey="audioUseV1";
bool stopLampAudio(){return true;}
LampAudioCaptureStatus lampAudioCaptureStatus(){return LampAudioCaptureStatus::Error;}
uint16_t NUM_LEDS=205;uint8_t Mode=4,Brightness=55;bool PowerOn=true;
uint8_t heatStorage[1024]{};uint8_t* splitHeat=heatStorage;
 uint8_t controlPixels[1024]{};uint8_t* leds=controlPixels;
 struct CRGB {static constexpr uint8_t Black=0;};
 void fill_solid(uint8_t* pixels,uint16_t count,uint8_t color){assert(count<=1024);memset(pixels,color,count);}
 struct {void setBrightness(uint8_t){}} FastLED;
 unsigned controlKnobChanges=0,controlUses=0;
 void syncLampKnob(){++controlKnobChanges;}void noteLampUpdateUse(){++controlUses;}
 void lampShowFrame(LampRuntimeMetrics::FrameKind){}
 bool leaveLampSceneForEffect(){return true;}
 constexpr uint8_t MODE_FIRE=4,LAMP_PROTOCOL_VERSION=1,LAMP_BASE_EFFECT_COUNT=38,LAMP_EFFECT_COUNT=47,LAMP_EFFECT_CAPACITY=LampEffects::Count;
uint8_t legacyEffectCount=47;
uint8_t lampSyncRole();
 uint8_t lampAvailableEffectCount(){return lampStyleUsesWholeStrip()?LampEffects::catalogCount({installed,following,false,lampSyncRole(),lampMicrophoneEnabled(),true}):edisonProfile?(installed?52:51):legacyEffectCount;}
bool lampEdisonProfileMatches(){return edisonProfile;}
bool lampEffectAvailable(uint8_t mode){
  if(lampStyleUsesWholeStrip())return LampEffects::available(mode,{installed,following,false,lampSyncRole(),lampMicrophoneEnabled(),true});
 if(mode<1||mode>lampAvailableEffectCount())return false;
 if(!edisonProfile)return true;
 if(mode<=38)return true;
 if(mode<=47)return installed||following;
 return lampSyncRole()==0&&(mode!=52||(installed&&lampMicrophoneEnabled()));
}
bool lampEffectAvailableWhile(uint8_t mode,bool wouldFollow){
  if(lampStyleUsesWholeStrip())return LampEffects::available(mode,{installed,wouldFollow,false,lampSyncRole(),lampMicrophoneEnabled(),true});
  if(mode<1||mode>lampAvailableEffectCount())return false;
  if(!edisonProfile)return true;
  if(mode<=38)return true;
  if(mode<=47)return installed||wouldFollow;
  return lampSyncRole()==0&&(mode!=52||(installed&&lampMicrophoneEnabled()));
}
bool lampEffectNeedsAudio(uint8_t mode){return (mode>=39&&mode<=47)||mode==52;}
struct Color {uint8_t enabled=1,r=70,g=220,b=255;};
Color getLampColor(uint8_t){return {1,255,255,255};}
struct Options {uint8_t speed=60,intensity=85,dual=1,r=255,g=65,b=170;};
Options getLampEffectOptions(uint8_t){return {100,100,1,255,255,255};}
struct RGB {uint8_t r=70,g=220,b=255;};
RGB fountainPaletteColor(unsigned){return {255,255,255};}RGB renderVuColor(unsigned){return {255,255,255};}
bool lampCalibrationActive(){return false;}bool lampCalibrationCenter(){return false;}unsigned lampCalibrationPosition(){return NUM_LEDS-1;}
struct {bool enabled=true,random=false;uint8_t category=0;uint32_t seconds=30;} lampRotation;
bool worstStatus=false;
uint32_t lampRenderedFrames=UINT32_MAX,lampMaxRenderUs=UINT32_MAX;
LampAudioFeatures getLampAudioFeatures(){LampAudioFeatures f{};f.sequence=f.timestamp=f.errors=f.overruns=UINT32_MAX;f.stackFree=6144;f.rms=f.peak=f.effectiveGain=f.noiseFloor=f.effectiveGate=f.bass=f.mid=f.treble=UINT16_MAX;f.beat=f.bassBeat=UINT32_MAX;f.level=255;f.error=INT32_MIN;return f;}
LampUpdateStatus getLampUpdateStatus(){LampUpdateStatus s{};s.phase=UPDATE_ERROR;s.progress=100;s.error=UPDATE_MEMORY;s.latest[0]=s.latest[1]=s.latest[2]=UINT16_MAX;s.route=UPDATE_ROUTE_MANUAL_UPLOAD;s.checkedAt=UINT32_MAX;s.writtenOffset=s.totalBytes=2031616;return s;}
FirmwareManifest candidate{};unsigned mux=0;
LampUpdateAutomatic::Service automaticService;
LampUpdateAutomatic::Snapshot automaticView;
void* worker=reinterpret_cast<void*>(1);bool healthy=false;uint32_t lastWorkerStackFree=0;LampUpdateWorkerAdmission workerAdmission;
constexpr int MALLOC_CAP_8BIT=1;
unsigned heap_caps_get_largest_free_block(int){return 327680;}
unsigned uxTaskGetStackHighWaterMark(void*){return 6144;}
namespace UpdatePublisher {bool enforced(){return false;}}
bool sendingFirmware=false;
namespace LampFirmwareRelay {bool sending(){return sendingFirmware;}}
bool policyNeedsReconcile=false,policyReadable=false;
bool reconcileUncertainPolicy(){return false;}
LampUpdatePolicy::Policy updatePolicy;
uint32_t policyRevision=UINT32_MAX;
LampUpdatePolicy::Eligibility policyEligibility(){return LampUpdatePolicy::InvalidPolicy;}
uint8_t lampRolloutAutomaticAdmissionReason(){return 4;}
uint8_t lampRolloutAutomaticAdmissionSnapshotReason(){return 4;}
String lampUpdatePolicyJson();String updateHttpDiagnostics();
std::atomic<int> httpStage{INT32_MIN},httpCode{INT32_MIN},httpHost{INT32_MIN},tlsError{INT32_MIN},tlsFlags{INT32_MIN},transportError{INT32_MIN};
namespace LampUpdateAttempt {unsigned mux=0;bool readable=false;uint8_t count=4;int find(const FirmwareManifest&){return 0;}
ATTEMPT_JSON
}
namespace LampUpdateJob {
Snapshot capture(){Snapshot value{};value.storageReady=true;return value;}
void appendJson(LampJsonSink& out,const Snapshot&,bool contractV2){out.concat(contractV2?"{\"version\":2,\"storageReady\":true,\"jobId\":\"\",\"targetId\":\"\",\"ownerId\":\"\",\"route\":0,\"target\":\"0.0.0\",\"sha256\":\"\",\"size\":0,\"state\":0,\"error\":0,\"revision\":0,\"confirmedBytes\":0,\"totalBytes\":0,\"terminal\":false}":"{\"version\":1,\"storageReady\":true,\"jobId\":\"\",\"target\":\"0.0.0\",\"sha256\":\"\",\"size\":0,\"state\":0,\"error\":0,\"revision\":0,\"terminal\":false}");}
}
constexpr int WL_CONNECTED=3;
enum wifi_ps_type_t {WIFI_PS_NONE=0};
int esp_wifi_get_ps(wifi_ps_type_t* mode){*mode=WIFI_PS_NONE;return ESP_OK;}
int esp_reset_reason(){return INT32_MIN;}
bool setupAP=false,scanActive=false;unsigned scanStartedAt=0,scanDuration=UINT32_MAX,scanPolls=UINT32_MAX;int scanCount=INT32_MIN;
String lampTemperatureJson(){return "{\"supported\":true,\"valid\":true,\"celsius\":125.00,\"peakCelsius\":125.00,\"sampleAgeMs\":4294967295,\"error\":null}";}
const char* dnsText[2]={nullptr,nullptr};
struct Print {virtual size_t write(uint8_t)=0;virtual ~Print()=default;};
struct IPAddress {
 const char* text=nullptr;size_t size=0;bool mismatchedCount=false;
 const char* fixtureText()const{return text?text:worstStatus?"192.168.255.254":"0.0.0.0";}
 String toString()const{return fixtureText();}
 size_t printTo(Print& out)const{const auto* value=fixtureText();size_t written=0;
  for(size_t i=0,count=size?size:strlen(value);i<count;++i)written+=out.write(uint8_t(value[i]));
  return mismatchedCount?written+1:written;}
};
using Address=IPAddress;
struct {int status(){return 0;}Address localIP(){return {};}Address gatewayIP(){return {};}Address dnsIP(int index){return {dnsText[index]};}int RSSI(){return -128;}unsigned channel(){return 14;}String BSSIDstr(){return "aa:bb:cc:dd:ee:ff";}Address subnetMask(){return {};}unsigned softAPgetStationNum(){return 255;}} WiFi;
struct {void addServiceTxt(const char*,const char*,const char*,const String&) {}} MDNS;
using namespace LampSyncWire;
struct {uint8_t role=1;char leader[13]="aabbccddeeff",key[33]="0123456789abcdef0123456789abcdef";} config;
uint8_t lampSyncRole(){return config.role;}
struct Peer {Packet info{};bool joined=false;uint32_t seen=1000,subscribed=1000;bool udpKnown=false,radioKnown=true;uint32_t udpSeen=1000,radioSeen=1000;Address ip;uint8_t radioChannel=6;} peers[31];
struct {uint8_t count=9;char order[32][13]{};} sceneConfig;
char identity[13]="aabbccddeeff";
bool paused=false,followingRadio=true,started=false,serviceBlocked=false;
uint8_t wireVersion=LegacyVersion;
uint64_t nonce=0x123456789abcdef0ULL;
bool slotSaved=false;struct {char leader[13]{};} followerSlot;
uint32_t slotSaveFailures=0,incompatibleSubscriptions=0;
uint32_t receivedPackets=20,discoveries=8,authFailures=0,subscriptionsSent=8,framesReceived=20,clockDrops=0;
namespace LampEspNow {
Status status(){Status s{};s.active=true;s.channel=14;s.received=s.receiveDropped=s.sent=s.sendFailed=s.sendDropped=s.channelChanges=UINT32_MAX;return s;}
}
SYNC_JSON_SNAPSHOT;
Visual lampGroupVisual(){Visual visual{};visual.scene=32;visual.count=sceneConfig.count;visual.sceneSpeed=100;visual.sceneIntensity=100;memset(visual.scenePrimary,255,3);memset(visual.sceneSecondary,255,3);return visual;}
unsigned syncMutations=0,sceneMutations=0,pauseMutations=0,resumeMutations=0;
bool configureLampSync(uint8_t role,const String&,const String&,uint8_t protocol=2,const String& expected=""){if(expected.length()&&expected!=lampSyncIncarnation())return false;++syncMutations;return role<=2&&supportedVersion(protocol);}
bool configureLampScene(uint8_t,uint8_t,uint8_t,const uint8_t*,const uint8_t*){++sceneMutations;return config.role==1;}
void pauseLampSync(){++pauseMutations;}void resumeLampSync(){++resumeMutations;}
bool configureLampSyncPause(bool pause){if(pause)++pauseMutations;else ++resumeMutations;return true;}
String lampSyncInvite(){return String("CL1-")+config.leader+"-"+config.key;}
String lampSyncJson(uint8_t peerCursor=0,uint8_t peerLimit=8);
bool appendLampSyncJson(String&,uint8_t peerCursor=0,uint8_t peerLimit=8);
'''
        main = r'''
LampSettings stored(){LampSettings value{};const auto& bytes=Preferences::storage.at("settings");assert(bytes.size()==sizeof(value));memcpy(&value,bytes.data(),sizeof(value));return value;}
void initial(){
 lampSettings={};lampSettings.version=1;lampSettings.ledCount=134;lampSettings.milliAmps=500;lampSettings.brightness=88;lampSettings.startupMode=4;
 strcpy(lampSettings.ssid,"Saved network");strcpy(lampSettings.wifiPassword,"wifi-password-private");strcpy(lampSettings.adminPassword,"admin-password-private");
 strcpy(sceneConfig.order[0],identity);
 for(unsigned i=0;i<8;++i){auto& peer=peers[i];snprintf(peer.info.sender,13,"%012x",i+1);peer.info.role=2;peer.info.microphone=1;memset(peer.info.name,'N',48);peer.info.name[48]=0;peer.joined=true;strcpy(sceneConfig.order[i+1],peer.info.sender);}
 Preferences prefs;assert(prefs.putBytes("settings",&lampSettings,sizeof(lampSettings))==sizeof(lampSettings));
}
int main(int argc,char** argv){
 initial();
 uint32_t parsedSize=0;
 for(const char* size:{"999999","1000000","2031616"}){
  lampServer.arguments={{"size",size}};
  assert(readNumber("size",288,2031616,parsedSize)&&parsedSize==strtoul(size,nullptr,10));
 }
 for(const char* size:{"2031617","10000000","20316x6","287"}){
  lampServer.arguments={{"size",size}};
  assert(!readNumber("size",288,2031616,parsedSize));
 }
 lampServer.arguments={{"brightness","0000255"}};
 assert(!readNumber("brightness",1,255,parsedSize));
 lampServer.arguments.clear();
 lampMidpoint=102;
 lampServer.on("/api/state",HTTP_GET,sendLampState);
 lampServer.on("/api/config",HTTP_POST,saveLampConfiguration);
 registerRoutes();
 beginLampStyle();assert(lampStyleCode()==0);
 // Captured update fields are immutable between count and write. The real
 // capture/append functions must not re-read time, quarantine or policy state.
 const auto updateWrites=Preferences::writes;const auto updateReserves=String::reserveCalls;
 const auto capturedUpdate=captureLampUpdateJson(true);
 assert(String::reserveCalls==updateReserves&&Preferences::writes==updateWrites);
 const auto frozenUpdate=lampJsonReply([&](LampJsonSink& out){appendLampUpdateJson(out,capturedUpdate,true);});
 assert(!frozenUpdate.isEmpty()&&!strcmp(capturedUpdate.deviceId,"aabbccddeeff"));
 assert(frozenUpdate.find("\"sending\"")==std::string::npos);
 sendingFirmware=true;
 const auto capturedSender=captureLampUpdateJson(true);
 sendingFirmware=false;
 for(const bool standalone:{false,true}){
  const auto senderJson=lampJsonReply([&](LampJsonSink& out){appendLampUpdateJson(out,capturedSender,standalone);});
  assert(senderJson.find("\"sending\":true")!=std::string::npos&&senderJson.find("\"receiver\":false")!=std::string::npos);
 }
 const auto savedPolicy=updatePolicy;const auto savedAutomatic=automaticView;
 const auto savedPolicyRevision=policyRevision,savedMillis=fakeMillis;
 const auto savedPolicyReadable=policyReadable,savedAttemptReadable=LampUpdateAttempt::readable;
 const auto savedAttemptCount=LampUpdateAttempt::count;
 policyRevision=7;policyReadable=true;strcpy(updatePolicy.timezone,"UTC0");
 LampUpdateAttempt::readable=true;LampUpdateAttempt::count=0;fakeMillis+=999999;
 automaticView.state=LampUpdateAutomatic::Waiting;automaticView.reason=LampUpdateAutomatic::InternetUnavailable;
 const auto writtenUpdate=lampJsonReply([&](LampJsonSink& out){appendLampUpdateJson(out,capturedUpdate,true);});
 assert(writtenUpdate==frozenUpdate&&Preferences::writes==updateWrites);
 updatePolicy=savedPolicy;automaticView=savedAutomatic;policyRevision=savedPolicyRevision;fakeMillis=savedMillis;
 policyReadable=savedPolicyReadable;LampUpdateAttempt::readable=savedAttemptReadable;LampUpdateAttempt::count=savedAttemptCount;
 // Real bounded text capture rejects truncation and embedded NULs, without
 // touching either output or surrounding bytes on failure.
 struct {char before='L';char text[64]{};char after='R';} textGuard;
 assert(captureLampNetworkText(textGuard.text,sizeof(textGuard.text),"A")&&!strcmp(textGuard.text,"A"));
 const String maxText(63,'x');assert(captureLampNetworkText(textGuard.text,sizeof(textGuard.text),maxText));
 assert(!strcmp(textGuard.text,maxText.c_str())&&textGuard.before=='L'&&textGuard.after=='R');
 char capturedBytes[64];memcpy(capturedBytes,textGuard.text,sizeof(capturedBytes));
 for(const auto& malformed:{String(),String(64,'x'),String(std::string("a\0b",3))}){
  assert(!captureLampNetworkText(textGuard.text,sizeof(textGuard.text),malformed));
  assert(!memcmp(capturedBytes,textGuard.text,sizeof(capturedBytes))&&textGuard.before=='L'&&textGuard.after=='R');
 }
 assert(!captureLampNetworkText(textGuard.text,0,"A")&&!memcmp(capturedBytes,textGuard.text,sizeof(capturedBytes)));
 // The fixed Print destination never allocates an SDK String. A formatter
 // overflow, embedded NUL, empty output or dishonest byte count fails closed.
 assert(captureLampNetworkAddress(textGuard.text,sizeof(textGuard.text),IPAddress{maxText.c_str()}));
 assert(!strcmp(textGuard.text,maxText.c_str())&&textGuard.before=='L'&&textGuard.after=='R');
 const String overlongAddress(64,'x');
 for(const auto& malformed:{IPAddress{""},IPAddress{overlongAddress.c_str()},IPAddress{"ab\0cd",5},IPAddress{"127.0.0.1",0,true}}){
  assert(!captureLampNetworkAddress(textGuard.text,sizeof(textGuard.text),malformed));
  assert(textGuard.before=='L'&&textGuard.after=='R');
 }
 assert(!captureLampNetworkAddress(textGuard.text,0,IPAddress{"127.0.0.1"})&&textGuard.before=='L'&&textGuard.after=='R');
 // SDK DNS addresses may be IPv6. Complete state preserves exact strings;
 // failed captures return 503 without any saved or live lamp mutation.
 const auto networkWrites=Preferences::writes;const auto networkStorage=Preferences::storage;
 const String savedHost=lampHost;
 dnsText[0]="2001:db8:0123:4567:89ab:cdef:0123:4567";dnsText[1]="fe80::abcd:ef12:3456:7890%12";
 const auto ipv6State=lampControlRequest(LampControlEndpoint::State,false,"");
 assert(ipv6State.status==200&&ipv6State.body.find("\"dns\":[\"2001:db8:0123:4567:89ab:cdef:0123:4567\",\"fe80::abcd:ef12:3456:7890%12\"]")!=String::npos);
 for(const char* invalid:{"","xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}){
  dnsText[0]=invalid;const auto denied=lampControlRequest(LampControlEndpoint::State,false,"");
  assert(denied.status==503&&!lampServer.controlActive());
 }
 dnsText[0]=dnsText[1]=nullptr;
 lampHost=String(57,'h');assert(lampControlRequest(LampControlEndpoint::State,false,"").status==200);
 lampHost=String(58,'h');assert(lampControlRequest(LampControlEndpoint::State,false,"").status==503);
 lampHost=String();assert(lampControlRequest(LampControlEndpoint::State,false,"").status==503);
 lampHost=String(std::string("host\0tail",9));assert(lampControlRequest(LampControlEndpoint::State,false,"").status==503);
 lampHost=savedHost;
 assert(Preferences::writes==networkWrites&&Preferences::storage==networkStorage&&Mode==4&&Brightness==55&&PowerOn&&!restartAt);
 // The shared trusted BLE/mesh entry point refuses before form allocation,
 // decode, handler state, or NVS ownership. Recovery never replays a denial.
 static_assert(LampControlResourcePolicy::MinFreeHeapBytes==24576);
 static_assert(LampControlResourcePolicy::MinLargestBlockBytes==6160);
 const auto deniedStorage=Preferences::storage;
 const auto deniedWrites=Preferences::writes;
 const auto deniedReserves=String::reserveCalls;
 for(const auto& budget:{std::pair<uint32_t,uint32_t>{16384,24000},{24575,24000},{24576,6159}}){
  fakeFreeHeap=budget.first;fakeLargestBlock=budget.second;
  for(const char* form:{"name=Blocked","name=%QQ"}){
   const auto denied=lampControlRequest(LampControlEndpoint::Name,true,form);
   assert(denied.status==503&&denied.body=="Control resources unavailable. This request was not executed.");
  }
  assert(lampControlRequest(LampControlEndpoint::Config,true,"leds=205&milliamps=700&brightness=88&mode=4").status==503);
  assert(lampControlRequest(LampControlEndpoint::OfflineJoin,true,"id=aabbccddeeff").status==404);
  assert(!lampServer.controlActive()&&Preferences::writes==deniedWrites&&Preferences::storage==deniedStorage);
  assert(String::reserveCalls==deniedReserves&&lampName=="Test lamp"&&Mode==4&&Brightness==55&&PowerOn&&!restartAt);
 }
 fakeFreeHeap=16316;fakeLargestBlock=7668;
 assert(Preferences::writes==deniedWrites&&Preferences::storage==deniedStorage&&lampName=="Test lamp");
 const auto admitted=lampControlRequest(LampControlEndpoint::State,false,"");
 assert(admitted.status==200&&String::reserveCalls>deniedReserves&&Preferences::writes==deniedWrites);
 fakeFreeHeap=8703;
 assert(lampControlRequest(LampControlEndpoint::State,false,"").status==503&&Preferences::writes==deniedWrites);
 fakeFreeHeap=327680;fakeLargestBlock=UINT32_MAX;
 // Classification is authenticated metadata, even for a current follower.
 const auto hardwareBefore=Preferences::storage.at("settings");
 lampServer.arguments={{"style","3"}};lampServer.headers={{"X-Lamp-Token",lampToken}};lampServer.httpAuthorized=false;
 lampServer.invokeHttp("/api/style",HTTP_POST);assert(lampServer.responseStatus==401&&lampStyleCode()==0);
 lampServer.httpAuthorized=true;lampServer.headers["X-Lamp-Token"]="bad";
 lampServer.invokeHttp("/api/style",HTTP_POST);assert(lampServer.responseStatus==403&&lampStyleCode()==0);
 following=true;auto styleResult=lampControlRequest(LampControlEndpoint::Style,true,"style=3");
 assert(styleResult.status==200&&lampStyleCode()==3&&!restartAt&&Preferences::storage.at("settings")==hardwareBefore&&Mode==4&&Brightness==55&&PowerOn);
 following=false;
 const auto factoryWrites=Preferences::writes;factoryLocked=true;
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=3").status==409&&lampStyleCode()==0&&Preferences::writes==factoryWrites);
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=1").status==409&&Preferences::writes==factoryWrites);
 assert(!configureLampStyle(1));factoryLocked=false;assert(lampStyleCode()==3);
 // Additive Edison metadata is supported without changing any measured hardware,
 // local playback or startup values. Factory-locked lamps still reject changes.
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=4").status==200&&lampStyleCode()==4);
 assert(!strcmp(lampStyleId(),"edison")&&!strcmp(lampStyleFamily(),"edison")&&Preferences::storage.at("settings")==hardwareBefore&&Mode==4&&Brightness==55&&PowerOn&&!restartAt);
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=5").status==200&&lampStyleCode()==5&&lampStyleUsesWholeStrip());
 assert(!strcmp(lampStyleId(),"sonata")&&!strcmp(lampStyleFamily(),"sonata")&&Preferences::storage.at("settings")==hardwareBefore&&Mode==4&&Brightness==55&&PowerOn&&!restartAt);
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=3").status==200&&lampStyleCode()==3);
 assert(!lampStyleUsesWholeStrip());
 for(const char* body:{"","style=-1","style=6","style=1x","style=3&style=1"})assert(lampControlRequest(LampControlEndpoint::Style,true,body).status==400);
 Preferences::failWrites=true;assert(lampControlRequest(LampControlEndpoint::Style,true,"style=1").status==500&&lampStyleCode()==3);Preferences::failWrites=false;
 resetPending=true;assert(lampControlRequest(LampControlEndpoint::Style,true,"style=1").status==409&&lampStyleCode()==3);resetPending=false;
 wifiSetupBusy=true;assert(lampControlRequest(LampControlEndpoint::Style,true,"style=1").status==409&&lampStyleCode()==3);wifiSetupBusy=false;
 otaActive=true;assert(lampControlRequest(LampControlEndpoint::Style,true,"style=1").status==409&&lampStyleCode()==3);otaActive=false;
 ownsUpdate=true;assert(lampControlRequest(LampControlEndpoint::Style,true,"style=1").status==409&&lampStyleCode()==3);ownsUpdate=false;
 beginLampStyle();assert(lampStyleCode()==3);
 const String hardware="leds=205&milliamps=700&brightness=88&mode=4";
 // Real HTTP authentication/token checks still run after a private BLE context.
 lampServer.arguments={{"leds","205"},{"milliamps","700"},{"brightness","88"},{"mode","4"},{"ssid","Saved network"},{"control","true"}};
 lampServer.headers={{"X-Lamp-Token",lampToken}};lampServer.httpAuthorized=false;
 const auto original=Preferences::storage["settings"];
 lampServer.invokeHttp("/api/config",HTTP_POST);assert(lampServer.responseStatus==401&&Preferences::storage["settings"]==original);
 lampServer.httpAuthorized=true;lampServer.headers["X-Lamp-Token"]="incorrect";
 lampServer.invokeHttp("/api/config",HTTP_POST);assert(lampServer.responseStatus==403&&Preferences::storage["settings"]==original);
 const int authBefore=lampServer.authCalls;
 auto result=lampControlRequest(LampControlEndpoint::Config,true,hardware);
 assert(result.status==200&&lampServer.authCalls==authBefore&&!lampServer.controlActive());
 auto next=stored();assert(next.ledCount==205&&next.milliAmps==700&&next.brightness==88&&next.startupMode==4);
 assert(!strcmp(next.ssid,"Saved network")&&!strcmp(next.wifiPassword,"wifi-password-private")&&!strcmp(next.adminPassword,"admin-password-private"));
 assert(lampSettings.ledCount==134&&lampSettings.brightness==88&&lampSettings.startupMode==4);
 assert(lampServer.arg("ssid")=="Saved network"&&lampServer.arg("leds")=="205");
 assert(lampServer.header("X-Lamp-Token")=="incorrect"&&lampServer.uri()=="/api/config");
 assert(lampServer.authenticate("lamp","ignored"));
 // Startup defaults change only when the caller explicitly chooses them.
 result=lampControlRequest(LampControlEndpoint::Config,true,"leds=205&milliamps=700&brightness=99&mode=8");
 assert(result.status==200);next=stored();assert(next.brightness==99&&next.startupMode==8&&!strcmp(next.ssid,"Saved network"));
 // Optional hardware microphone configuration uses the actual production
 // settings helper. Its saved change applies only at reboot, retaining tuning.
 assert(Preferences::storage.count("audioV2")==0);
 assert(saveLampMicrophoneInstalled(true));const auto originalAudio=Preferences::storage.at("audioV2");
 const auto originalHardware=Preferences::storage.at("settings");
 const auto microphoneCalls=Preferences::audioWrites;
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware);
 assert(result.status==200&&Preferences::audioWrites==microphoneCalls&&Preferences::storage.at("audioV2")==originalAudio);
 restartAt=0;const auto validationWrites=Preferences::writes;
 for(const char* value:{"","-1","2","1x","true"}){
  result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&microphoneInstalled="+value);
  assert(result.status==400&&Preferences::writes==validationWrites&&!restartAt&&lampHasMicrophone());
 }
 Preferences::failKey="audioV2";
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&microphoneInstalled=0");
 assert(result.status==500&&Preferences::storage.at("audioV2")==originalAudio&&!restartAt);
 Preferences::failKey="";
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&microphoneInstalled=0");
 assert(result.status==200&&restartAt==2200&&lampHasMicrophone());
 const auto disabledAudio=Preferences::storage.at("audioV2");assert(disabledAudio.size()==7&&disabledAudio[0]==2&&disabledAudio[1]==0);
 for(unsigned i=2;i<7;++i)assert(disabledAudio[i]==originalAudio[i]);
 assert(lampSettings.ledCount==134&&Mode==4&&Brightness==55&&PowerOn);
 auto microphoneSettings=stored();assert(!strcmp(microphoneSettings.ssid,"Saved network")&&!strcmp(microphoneSettings.wifiPassword,"wifi-password-private")&&!strcmp(microphoneSettings.adminPassword,"admin-password-private"));
 Preferences::storage["audioV2"]=originalAudio;Preferences::storage["settings"]=originalHardware;restartAt=0;
 // The second durable write fails: the actual handler restores the previous
 // microphone state and never schedules reboot or changes runtime hardware.
 Preferences::failKey="settings";
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&microphoneInstalled=0");
 assert(result.status==500&&result.body.find("Nothing changed")!=String::npos&&Preferences::storage.at("audioV2")==originalAudio&&Preferences::storage.at("settings")==originalHardware&&!restartAt);
 // A failed rollback must report a real partial outcome, not 'nothing changed'.
 Preferences::audioWrites=0;Preferences::failAudioAfter=1;
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&microphoneInstalled=0");
 assert(result.status==500&&result.body.find("rollback was not confirmed")!=String::npos&&Preferences::storage.at("audioV2")[1]==0&&Preferences::storage.at("settings")==originalHardware&&!restartAt&&lampHasMicrophone());
 Preferences::failKey="";Preferences::failAudioAfter=0;Preferences::storage["audioV2"]=originalAudio;
 colorsSaved=false;
 result=lampControlRequest(LampControlEndpoint::Config,true,"leds=300&milliamps=900&brightness=99&mode=8&microphoneInstalled=0");
 assert(result.status==500&&result.body.find("Settings saved")!=String::npos&&stored().ledCount==300&&Preferences::storage.at("audioV2")[1]==0&&!restartAt);
 colorsSaved=true;Preferences::storage["audioV2"]=originalAudio;Preferences::storage["settings"]=originalHardware;
 const auto saved=Preferences::storage["settings"];
 restartAt=0;Preferences::failWrites=true;
 result=lampControlRequest(LampControlEndpoint::Config,true,"leds=300&milliamps=800&brightness=120&mode=9");
 assert(result.status==500&&Preferences::storage["settings"]==saved&&!restartAt&&lampSettings.ledCount==134);
 Preferences::failWrites=false;Preferences::failOpen=true;
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware);assert(result.status==500&&Preferences::storage["settings"]==saved&&!restartAt);
 Preferences::failOpen=false;
 for(const char* form:{"leds=0&milliamps=700&brightness=99&mode=8","leds=1025&milliamps=700&brightness=99&mode=8","leds=205&milliamps=99&brightness=99&mode=8","leds=205&milliamps=700&brightness=0&mode=8","leds=205&milliamps=700&brightness=99&mode=48","leds=205&milliamps=700&brightness=99&mode=8&adminPassword=short"}){
   result=lampControlRequest(LampControlEndpoint::Config,true,form);assert(result.status==400&&Preferences::storage["settings"]==saved);
 }
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&ssid=Different");assert(result.status==400&&Preferences::storage["settings"]==saved);
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&ssid=Saved+network&wifiPassword=&adminPassword=");
 assert(result.status==200);next=stored();assert(!strcmp(next.ssid,"Saved network")&&!strcmp(next.wifiPassword,"wifi-password-private")&&!strcmp(next.adminPassword,"admin-password-private"));
 Preferences::storage["settings"]=saved;
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&ssid=");assert(result.status==200);next=stored();assert(!next.ssid[0]&&!next.wifiPassword[0]&&!strcmp(next.adminPassword,"admin-password-private"));
 result=lampControlRequest(LampControlEndpoint::Config,true,hardware+"&forgetWifi=1");assert(result.status==200);next=stored();assert(!next.ssid[0]&&!next.wifiPassword[0]&&next.brightness==88&&next.startupMode==4);
 Preferences::storage["settings"]=saved;
 following=true;result=lampControlRequest(LampControlEndpoint::Config,true,hardware);assert(result.status==409&&Preferences::storage["settings"]==saved);
 lampServer.headers["X-Lamp-Token"]=lampToken;lampServer.invokeHttp("/api/config",HTTP_POST);assert(lampServer.responseStatus==409&&Preferences::storage["settings"]==saved);following=false;
 otaActive=true;result=lampControlRequest(LampControlEndpoint::Config,true,hardware);assert(result.status==409);otaActive=false;
 ownsUpdate=true;result=lampControlRequest(LampControlEndpoint::Group,true,"role=0");assert(result.status==409&&!syncMutations);
 lampServer.arguments={{"role","0"}};lampServer.invokeHttp("/api/sync",HTTP_POST);assert(lampServer.responseStatus==409&&!syncMutations);ownsUpdate=false;
 result=lampControlRequest(LampControlEndpoint::Group,true,"action=pause");assert(result.status==200&&pauseMutations==1);
 result=lampControlRequest(LampControlEndpoint::Group,true,"action=resume");assert(result.status==200&&resumeMutations==1);
 const auto beforeFence=syncMutations;
 result=lampControlRequest(LampControlEndpoint::Group,true,"role=0&expectedIncarnation=00000000000000000000000000000000");assert(result.status==409&&syncMutations==beforeFence);
 for(const char* fence:{"","aa","FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF"}){result=lampControlRequest(LampControlEndpoint::Group,true,String("role=0&expectedIncarnation=")+fence);assert(result.status==400&&syncMutations==beforeFence);}
 result=lampControlRequest(LampControlEndpoint::Group,true,String("role=0&expectedIncarnation=")+lampSyncIncarnation());assert(result.status==200&&syncMutations==beforeFence+1);
 lampServer.arguments={{"role","0"},{"expectedIncarnation","00000000000000000000000000000000"}};lampServer.invokeHttp("/api/sync",HTTP_POST);assert(lampServer.responseStatus==409&&syncMutations==beforeFence+1);
 const String scene="scene=32&speed=60&intensity=85&r=70&g=220&b=255&r2=255&g2=65&b2=170";
 config.role=2;result=lampControlRequest(LampControlEndpoint::Scene,true,scene);assert(result.status==409&&sceneMutations==1);config.role=1;
 result=lampControlRequest(LampControlEndpoint::Scene,true,scene);assert(result.status==200&&sceneMutations==2);
 // Percent decoding reaches the actual name/NVS handler as correct UTF-8.
 result=lampControlRequest(LampControlEndpoint::Name,true,"name=%E2%9C%A8%C3%A9+coil");assert(result.status==200&&lampName=="\xe2\x9c\xa8\xc3\xa9 coil"&&Preferences::strings["name"]==lampName);
 result=lampControlRequest(LampControlEndpoint::Name,true,"name=A%2BB%26C%3D%E2%9C%A8");assert(result.status==200&&lampName=="A+B&C=\xe2\x9c\xa8");
 const auto beforeMalformed=Preferences::writes;
 for(const char* body:{"name=Good&name=Other","name=Good&na%6De=Other","name=Good&","name","=Good","name=%","name=%0","name=%QQ","name=%00","name=%1F","name=%7F","name=%C0%AF","name=%ED%A0%80","name=%F4%90%80%80","name=%E2%82","name=%80"}){
   result=lampControlRequest(LampControlEndpoint::Name,true,body);assert(result.status==400&&!lampServer.controlActive()&&Preferences::writes==beforeMalformed);
 }
 String embedded="name=Good";embedded.push_back(char(0));embedded+="extra";result=lampControlRequest(LampControlEndpoint::Name,true,embedded);assert(result.status==400);
 embedded="name=";embedded.push_back(char(1));result=lampControlRequest(LampControlEndpoint::Name,true,embedded);assert(result.status==400);
 String fields="name=TwentyFour";for(unsigned i=0;i<23;++i)fields+=String("&field")+String(i)+"=";
 result=lampControlRequest(LampControlEndpoint::Name,true,fields);assert(result.status==200);
 fields+="&overflow=";result=lampControlRequest(LampControlEndpoint::Name,true,fields);assert(result.status==400);
 String boundary="name=Boundary&padding=";boundary+=std::string(1024-boundary.length(),'x');
 result=lampControlRequest(LampControlEndpoint::Name,true,boundary);assert(result.status==200);
 boundary+='x';result=lampControlRequest(LampControlEndpoint::Name,true,boundary);assert(result.status==400);
 result=lampControlRequest(LampControlEndpoint::Name,true,"name=");assert(result.status==400);
 result=lampControlRequest(LampControlEndpoint::State,false,"name=unused");assert(result.status==400);
 result=lampControlRequest(LampControlEndpoint::OfflineJoin,true,"id=aabbccddeeff");assert(result.status==404&&!lampServer.controlActive());
 // Reentrant execution cannot replace the outer trusted URI/argument context.
 lampServer.setControlRead(LampControlEndpoint::Sync,[]{assert(lampServer.controlActive()&&lampServer.uri()=="/api/sync");const auto nested=lampServer.executeControl(LampControlEndpoint::Name,true,"name=Nested");assert(nested.status==409&&lampServer.uri()=="/api/sync");lampServer.send(200,"text/plain","Outer context kept");});
 result=lampControlRequest(LampControlEndpoint::Sync,false,"");assert(result.status==200&&result.body=="Outer context kept"&&!lampServer.controlActive());
 // Explicit private invite can return the key; regular snapshots never do.
 result=lampControlRequest(LampControlEndpoint::SyncInvite,true,"");assert(result.status==200&&result.body.find(config.key)!=String::npos);
 // New optional contracts call the production handlers and storage helpers.
 // Save one absolute field; calibration/startup/light/group state stays local.
 const auto originalCenter=lampMidpoint;const auto originalLight=getLampColor(Mode);
 const auto originalTuning=std::vector<uint16_t>{gain,gate,scale};const auto originalSettings=Preferences::storage.at("settings");
 result=lampControlRequest(LampControlEndpoint::Geometry,true,"pathVersion=1&path=1");assert(result.status==200&&lampMotionPath==1&&lampMidpoint==originalCenter);
 const auto pathWrites=Preferences::writes;assert(lampControlRequest(LampControlEndpoint::Geometry,true,"pathVersion=1&path=1").status==200&&Preferences::writes==pathWrites);
 for(const char* body:{"pathVersion=1&path=2","pathVersion=2&path=1","pathVersion=1&path=1&midpoint=5","pathVersion=1&path=1&unexpected=1","path=1","pathVersion=1&path=0&path=1"})assert(lampControlRequest(LampControlEndpoint::Geometry,true,body).status==400);
 assert(Preferences::writes==pathWrites&&lampMotionPath==1&&lampMidpoint==originalCenter);
 ownsUpdate=true;assert(lampControlRequest(LampControlEndpoint::Geometry,true,"pathVersion=1&path=0").status==409);ownsUpdate=false;
 assert(lampControlRequest(LampControlEndpoint::Geometry,true,"pathVersion=1&path=0").status==200&&lampMotionPath==0);
 result=lampControlRequest(LampControlEndpoint::Audio,true,"action=use&useVersion=1&enabled=0");assert(result.status==200&&!lampMicrophoneEnabled()&&lampHasMicrophone());
 const auto useWrites=Preferences::writes;assert(lampControlRequest(LampControlEndpoint::Audio,true,"action=use&useVersion=1&enabled=0").status==200&&Preferences::writes==useWrites);
 for(const char* body:{"action=use&useVersion=2&enabled=1","action=use&useVersion=1&enabled=2","action=use&enabled=1","action=use&useVersion=1&enabled=1&gain=8","action=use&useVersion=1&enabled=1&enabled=0"})assert(lampControlRequest(LampControlEndpoint::Audio,true,body).status==400);
 assert(Preferences::writes==useWrites&&!lampMicrophoneEnabled());
 installed=false;assert(lampControlRequest(LampControlEndpoint::Audio,true,"action=use&useVersion=1&enabled=1").status==409);installed=true;
 ownsUpdate=true;assert(lampControlRequest(LampControlEndpoint::Audio,true,"action=use&useVersion=1&enabled=1").status==409);ownsUpdate=false;
 fakeFreeHeap=16316;fakeLargestBlock=7668;const auto beforeAudioRead=Preferences::writes;
 result=lampControlRequest(LampControlEndpoint::Audio,false,"");assert(result.status==200&&result.body.find("\"enabled\":false")!=String::npos&&Preferences::writes==beforeAudioRead);
 fakeFreeHeap=327680;fakeLargestBlock=UINT32_MAX;
 assert(Preferences::storage.at("settings")==originalSettings&&lampMidpoint==originalCenter&&std::vector<uint16_t>({gain,gate,scale})==originalTuning&&getLampColor(Mode).r==originalLight.r);
 // Corrupt/future permission cannot be converted into a successful save.
 Preferences::storage[UseKey]={2,0,0,0};const auto corruptWrites=Preferences::writes;
 result=lampControlRequest(LampControlEndpoint::Audio,true,"action=use&useVersion=1&enabled=1");assert(result.status==500&&!lampMicrophoneEnabledKnown()&&Preferences::writes==corruptWrites);
 enabledStored=false;enabled=false;preferenceHealthy=true;Preferences::storage.erase(UseKey);assert(saveLampMicrophoneEnabled(false));
 // Probe the complete production serializer through real HTTP; the private
 // adapter's 8 KiB guard remains unmodified and is separately checked below.
 // The common response must not require one contiguous 8 KiB allocation.
 const auto writesBeforeReserveFailure=Preferences::writes;
 String::failNextReserve=true;const auto reserveFailuresBefore=String::reserveFailures;
 lampServer.httpAuthorized=true;lampServer.invokeHttp("/api/state",HTTP_GET);
 assert(lampServer.responseStatus==503&&String::reserveFailures==reserveFailuresBefore+1&&Preferences::writes==writesBeforeReserveFailure);
 assert(lampServer.responseBody=="State response memory unavailable. Nothing changed.");
 String::failNextReserve=false;
 const auto concatFailuresBefore=String::concatFailures;
 String::failedConcatLiteral="{\"version\":";
 lampServer.invokeHttp("/api/state",HTTP_GET);
 assert(lampServer.responseStatus==503&&String::concatFailures==concatFailuresBefore+1&&Preferences::writes==writesBeforeReserveFailure);
 assert(lampServer.responseBody=="State response memory unavailable. Nothing changed.");
 assert(lampDiagnosticsJson().isEmpty()&&String::concatFailures>=concatFailuresBefore+2&&Preferences::writes==writesBeforeReserveFailure);
 String::failedConcatLiteral=nullptr;
 // A dishonest successful append that omits a complete, optional member can
 // leave syntactically valid JSON. Exact count/write ownership still rejects
 // it before sending success, without reparsing all keys/array lengths.
 String::droppedPrefix=",\"factoryReset\":true";
 lampServer.invokeHttp("/api/state",HTTP_GET);
 assert(lampServer.responseStatus==503&&Preferences::writes==writesBeforeReserveFailure);
 String::droppedPrefix=nullptr;
 const auto commonReservationsBefore=String::reserveCalls;
 lampServer.httpAuthorized=true;lampServer.invokeHttp("/api/state",HTTP_GET);
 assert(lampServer.responseStatus==200&&String::reserveCalls>commonReservationsBefore);
 auto snapshot=lampServer.responseBody;
 const size_t tokenStart=snapshot.find(",\"token\":");const size_t tokenEnd=snapshot.find(",\"name\":",tokenStart);
 assert(tokenStart!=String::npos&&tokenEnd!=String::npos);snapshot.erase(tokenStart,tokenEnd-tokenStart);
 assert(snapshot.find(lampToken)==String::npos&&snapshot.find("\"token\"")==String::npos);
 assert(snapshot.find(lampSettings.adminPassword)==String::npos&&snapshot.find(lampSettings.wifiPassword)==String::npos&&snapshot.find(config.key)==String::npos&&snapshot.find("CL1-")==String::npos);
 assert(snapshot.find("\"ssid\":\"Saved network\"")!=String::npos&&snapshot.find("\"transport\":\"esp-now\"")!=String::npos&&snapshot.find("\"sceneCount\":32")!=String::npos);
 if(argc>1){std::ofstream file(argv[1]);file<<snapshot;}
 // Full production state, 32 durable order positions and worst escaped names:
 // a bounded state hint and eight hints per dedicated page fit real BLE,
 // that omits colors/options/effects or silently truncates member identities.
 wireVersion=3;sceneConfig.count=32;worstStatus=true;started=true;
 NUM_LEDS=1024;lampMidpoint=1023;Mode=47;Brightness=255;PowerOn=false;
 lampSettings.startupMode=47;lampSettings.brightness=255;lampSettings.milliAmps=UINT16_MAX;
 lampName=std::string(48,'"');lampHost="coollamp-aabbccddeeff";
 memset(lampSettings.ssid,1,32);lampSettings.ssid[32]=0;
 updatePolicy.startMinute=1438;updatePolicy.endMinute=1439;updatePolicy.idleSeconds=86400;
 strcpy(updatePolicy.timezone,"ABCDEFGHIJKLMNOP14:59QRSTUVWX-14:59,M12.5.6/23:59,M12.5.6/23:59");
 assert(strlen(updatePolicy.timezone)==63&&LampUpdatePolicy::validTimezone(updatePolicy.timezone));
 gain=64;gate=1024;scale=400;lampRotation.seconds=UINT32_MAX;
 receivedPackets=discoveries=authFailures=subscriptionsSent=framesReceived=clockDrops=UINT32_MAX;
 slotSaveFailures=incompatibleSubscriptions=UINT32_MAX;
 for(unsigned i=0;i<31;++i){auto& peer=peers[i];snprintf(peer.info.sender,13,"%012x",i+1);peer.info.role=2;peer.info.version=3;peer.info.microphone=1;memset(peer.info.name,'"',48);peer.info.name[48]=0;peer.joined=true;strcpy(sceneConfig.order[i+1],peer.info.sender);}
 fakeMillis=UINT32_MAX;
 for(auto& peer:peers){peer.udpKnown=true;peer.radioChannel=14;peer.info.microphone=0;peer.joined=false;peer.seen=peer.subscribed=peer.udpSeen=peer.radioSeen=fakeMillis;}
 lampServer.httpAuthorized=true;lampServer.invokeHttp("/api/state",HTTP_GET);
 const auto completeHttpSnapshot=lampServer.responseBody;
 // Same source-backed state handler, explicit current appearance only. Every
 // setting/catalog and all47 tuple positions remain present; unrelated mode
 // entries are null, never fabricated from another lamp's appearance.
 lampServer.on("/api/state/current",HTTP_GET,sendLampState);lampServer.arguments.clear();
 const auto beforeProjectionWrites=Preferences::writes;
 lampServer.invokeHttp("/api/state/current",HTTP_GET);assert(lampServer.responseStatus==200&&lampServer.responseBody.find("\"stateView\":1")!=String::npos&&Preferences::writes==beforeProjectionWrites);
 const auto projectedHttp=lampServer.responseBody;
 auto projectedControl=lampServer.executeControl(LampControlEndpoint::State,false,"view=current",true);assert(projectedControl.status==200&&projectedControl.body.find("\"stateView\":1")!=String::npos&&projectedControl.body.find("\"token\"")==String::npos&&Preferences::writes==beforeProjectionWrites);
 if(argc>7){std::ofstream file(argv[7]);file<<"["<<completeHttpSnapshot<<","<<projectedHttp<<","<<projectedControl.body<<"]";}
 for(const char* body:{"view=current","view=future!","view=current&extra=1"})assert(lampServer.executeControl(LampControlEndpoint::State,false,body,false).status==400);
 for(const char* body:{"view=future!","view=current&extra=1","view=current&view=current"})assert(lampServer.executeControl(LampControlEndpoint::State,false,body,true).status==400);
 assert(lampServer.executeControl(LampControlEndpoint::Revision,false,"view=current",true).status==404);
 lampServer.arguments={{"extra","1"}};lampServer.invokeHttp("/api/state/current",HTTP_GET);assert(lampServer.responseStatus==400&&Preferences::writes==beforeProjectionWrites);lampServer.arguments.clear();
 lampServer.invokeHttp("/api/state",HTTP_GET);assert(lampServer.responseStatus==200&&lampServer.responseBody.find("stateView")==String::npos&&lampServer.responseBody==completeHttpSnapshot);
 // Same production serializers in the rich diagnostic reply: full durable
 // order, eight escaped hints and maximum lifetime/timing counters.
 diagnosticMetrics={};
 diagnosticMetrics.loops=diagnosticMetrics.shows=diagnosticMetrics.animationShows=UINT32_MAX;
 diagnosticMetrics.maxLoopUs=diagnosticMetrics.maxLoopGapUs=UINT32_MAX;
 diagnosticMetrics.maxNetworkServiceUs=diagnosticMetrics.maxBluetoothServiceUs=diagnosticMetrics.maxBeforeRenderUs=UINT32_MAX;
 diagnosticMetrics.maxShowUs=diagnosticMetrics.maxFrameGapUs=diagnosticMetrics.maxAnimationFrameGapUs=diagnosticMetrics.animationGapOverruns=UINT32_MAX;
 diagnosticMetrics.currentWindow={UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX};
 diagnosticMetrics.lastWindow=diagnosticMetrics.currentWindow;
 lampServer.measured={UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX,UINT32_MAX};
 const auto completeDiagnostic=lampDiagnosticsJson();assert(completeDiagnostic.length()>6144&&completeDiagnostic.length()<=8192);
 if(argc>6){std::ofstream file(argv[6]);file<<completeDiagnostic;}
 std::cout<<"MEASURE complete production diagnostic bytes="<<completeDiagnostic.length()<<" timing="<<lampRuntimeTimingJson().length()<<std::endl;
 const size_t privateOverhead=String(",\"token\":\"").length()+lampToken.length()+1;
 std::cout<<"MEASURE complete production HTTP state bytes="<<completeHttpSnapshot.length()<<" private equivalent="<<completeHttpSnapshot.length()-privateOverhead<<" firmware="<<lampUpdateJson().length()<<" audio="<<lampAudioJson().length()<<" stateSync="<<lampSyncJson(0,1).length()<<" dedicatedSync="<<lampSyncJson().length()<<std::endl;
 assert(completeHttpSnapshot.length()>6144&&completeHttpSnapshot.length()<=8192);
 if(argc>4){std::ofstream file(argv[4]);file<<completeHttpSnapshot;}
 const auto expandedSnapshot=lampControlSnapshotJson();assert(expandedSnapshot.length()>2&&expandedSnapshot.length()<8192);
 assert(expandedSnapshot.find("\"peerTotal\":31")!=String::npos&&expandedSnapshot.find("\"peerNext\":1")!=String::npos);
 const String dedicatedFirst=lampSyncJson();assert(dedicatedFirst.find("\"peerNext\":8")!=String::npos);
 // Continue from the state's next cursor through the production dedicated
 // serializer. Each hint must appear once across its bounded pages.
 String continuation="[";uint8_t cursor=1;bool first=true;
 while(cursor){const auto page=lampSyncJson(cursor);assert(page.length()<8192);if(!first)continuation+=',';first=false;continuation+=page;cursor=cursor+8<31?cursor+8:0;}
 continuation+=']';if(argc>5){std::ofstream file(argv[5]);file<<continuation;}
 if(argc>3){std::ofstream file(argv[3]);file<<expandedSnapshot;}
 result=lampControlRequest(LampControlEndpoint::Effects,false,"");assert(result.status==200&&result.body.find("\"id\":47")!=String::npos);
 if(argc>2){std::ofstream file(argv[2]);file<<result.body;}
 result=lampControlRequest(LampControlEndpoint::Effects,true,"");assert(result.status==404);
 // Maximal boot-token width and every legal escaped SSID byte remain bounded.
 char savedSsid[33];memcpy(savedSsid,lampSettings.ssid,sizeof(savedSsid));const String savedToken=lampToken;
 memset(lampSettings.ssid,'"',32);lampSettings.ssid[32]=0;lampToken=std::string(32,'f');
 const auto writesBeforeExtreme=Preferences::writes;
 lampServer.httpAuthorized=true;lampServer.invokeHttp("/api/state",HTTP_GET);
 assert(lampServer.responseStatus==200&&lampServer.responseBody.length()<=8192&&Preferences::writes==writesBeforeExtreme);
 assert(lampControlRequest(LampControlEndpoint::Audio,false,"").status==200);
 result=lampControlRequest(LampControlEndpoint::State,false,"");assert(result.status==200&&result.body.length()<=8192);
 const auto previousMotion=Preferences::storage.at(LAMP_MOTION_PATH_KEY);
 memset(lampSettings.ssid,1,32);
 Preferences::storage[LAMP_MOTION_PATH_KEY]={2,0,0};loadLampGeometry();lampMidpoint=1023;preferenceHealthy=false;
 lampServer.invokeHttp("/api/state",HTTP_GET);assert(lampServer.responseStatus==200&&lampServer.responseBody.length()<=8192);
 assert(lampServer.responseBody.find("\"motionPath\":null")!=String::npos&&lampServer.responseBody.find("\"enabled\":null")!=String::npos);
 std::cout<<"MEASURE maximal unknown-setting publicFullStateBytes="<<lampServer.responseBody.length()<<"\n";
 Preferences::storage[LAMP_MOTION_PATH_KEY]=previousMotion;loadLampGeometry();lampMidpoint=1023;preferenceHealthy=true;
 memset(lampSettings.ssid,1,32);lampServer.invokeHttp("/api/state",HTTP_GET);assert(lampServer.responseStatus==200&&lampServer.responseBody.length()<=8192&&Preferences::writes==writesBeforeExtreme);
 std::cout<<"MEASURE maximal escapedSSID32/token32 publicFullStateBytes="<<lampServer.responseBody.length()<<" protectedFullStateBytes="<<result.body.length()+128<<" compactAudioBytes="<<lampAudioJson().length()<<"\n";
 result=lampControlRequest(LampControlEndpoint::State,false,"");assert(result.status==200&&result.body.length()<=8192);
 memcpy(lampSettings.ssid,savedSsid,sizeof(savedSsid));lampToken=savedToken;
 lampServer.httpAuthorized=false;lampServer.headers["X-Lamp-Token"]=lampToken;lampServer.arguments={{"name","HTTP survives"},{"control","true"}};
 lampServer.invokeHttp("/api/name",HTTP_POST);assert(lampServer.responseStatus==401&&lampName!="HTTP survives");
 lampServer.httpAuthorized=true;lampServer.invokeHttp("/api/name",HTTP_POST);assert(lampServer.responseStatus==200&&lampName=="HTTP survives");
 lampServer.invokeHttp("/api/state",HTTP_GET);assert(lampServer.responseStatus==200&&lampServer.responseBody.find(lampToken)!=String::npos&&!lampServer.controlActive());
 // Checked count/write must refuse a failed output append, even for a small
 // nested field or array marker, without changing accepted lamp state/NVS.
 const auto writesBeforeSnapshotFailure=Preferences::writes;
 for(const char* prefix:{",\"firmware\":",",\"audio\":",",\"sync\":"}){
   String::failedConcatLiteral=prefix;lampServer.invokeHttp("/api/state",HTTP_GET);
   assert(lampServer.responseStatus==503&&!lampServer.controlActive());
 }
 String::failedConcatLiteral=nullptr;
 assert(Preferences::writes==writesBeforeSnapshotFailure);
 lampServer.invokeHttp("/api/state",HTTP_GET);assert(lampServer.responseStatus==200);
 for(const char* array:{"effects","colors","effectOptions","fountainColors","vuColors"}){
   const String marker=String("\"")+array+"\":[";String::failedConcatLiteral=marker.c_str();
   lampServer.invokeHttp("/api/state",HTTP_GET);
   assert(lampServer.responseStatus==503);
   assert(Preferences::writes==writesBeforeSnapshotFailure&&!lampServer.controlActive());
 }
 String::failedConcatLiteral=nullptr;lampServer.invokeHttp("/api/state",HTTP_GET);assert(lampServer.responseStatus==200);
 // Exercise the appended dense catalog and actual counted state serializers
 // with the measured factory identity, maximum existing counters/escaped text,
 // and all32 retained order positions. No descriptor read may write NVS.
 edisonProfile=factoryLocked=true;installed=enabled=preferenceHealthy=true;following=false;config.role=0;
 strcpy(LampModel::model.id,"edison-v1");strcpy(LampModel::model.name,"CoolLamp Edison");
 strcpy(LampModel::model.artwork,"edison");strcpy(LampModel::model.hardware,"unspecified");LampModel::model.preconfigured=true;
 NUM_LEDS=lampSettings.ledCount=222;lampMidpoint=81;Mode=52;
 memset(lampSettings.ssid,1,32);lampSettings.ssid[32]=0;lampToken=std::string(32,'f');lampName=std::string(48,'"');
 const auto edisonWrites=Preferences::writes,edisonColorsCalls=colorsSaveCalls;
 const auto edisonStorage=Preferences::storage;const auto edisonStartup=lampSettings.startupMode;
 const auto edisonRestart=restartAt;
 const auto edison52=lampControlRequest(LampControlEndpoint::Effects,false,"");
 assert(edison52.status==200&&edison52.body.length()<=8192&&lampStyleCode()==4);
 // A coordinator still advertises the dense Edison-capable slot table, with
 // new standalone effects unavailable. Use legacy mode47 for this valid group
 // state, retaining all32 durable positions and maximum status text/counters.
 config.role=1;Mode=47;
 lampServer.arguments.clear();lampServer.invokeHttp("/api/state",HTTP_GET);
 const auto edisonFullStatus=lampServer.responseStatus;const String edisonFull=lampServer.responseBody;
 if(edisonFullStatus==200)assert(!edisonFull.isEmpty()&&edisonFull.length()<=8192&&LampHttpJson::complete(edisonFull.c_str(),edisonFull.length()));
 else assert(edisonFullStatus==503&&edisonFull=="State response memory unavailable. Nothing changed.");
 const auto edisonProtectedFull=lampControlRequest(LampControlEndpoint::State,false,"");
 if(edisonProtectedFull.status==200)assert(!edisonProtectedFull.body.isEmpty()&&edisonProtectedFull.body.length()<=8192&&LampHttpJson::complete(edisonProtectedFull.body.c_str(),edisonProtectedFull.body.length()));
 else assert(edisonProtectedFull.status==503&&edisonProtectedFull.body=="State response memory unavailable. Nothing changed.");
 lampServer.arguments.clear();lampServer.invokeHttp("/api/state/current",HTTP_GET);
 assert(lampServer.responseStatus==200&&!lampServer.responseBody.isEmpty()&&lampServer.responseBody.length()<=8192);
 const String edisonGroupedCurrent=lampServer.responseBody;
 const auto edisonProtectedGroupedCurrent=lampServer.executeControl(LampControlEndpoint::State,false,"view=current",true);
 assert(edisonProtectedGroupedCurrent.status==200&&!edisonProtectedGroupedCurrent.body.isEmpty()&&edisonProtectedGroupedCurrent.body.length()<=8192);
 config.role=0;Mode=52;
 lampServer.arguments.clear();lampServer.invokeHttp("/api/state/current",HTTP_GET);
 assert(lampServer.responseStatus==200&&!lampServer.responseBody.isEmpty()&&lampServer.responseBody.length()<=8192);
 const String edisonCurrent=lampServer.responseBody;
 const auto edisonProtectedCurrent=lampServer.executeControl(LampControlEndpoint::State,false,"view=current",true);
 assert(edisonProtectedCurrent.status==200&&!edisonProtectedCurrent.body.isEmpty()&&edisonProtectedCurrent.body.length()<=8192&&edisonProtectedCurrent.body.find("\"token\"")==String::npos);
 assert(edisonCurrent.find("\"stateView\":1")!=String::npos&&edisonCurrent.find("edison-v1")!=String::npos);
 assert(Preferences::writes==edisonWrites&&Preferences::storage==edisonStorage&&colorsSaveCalls==edisonColorsCalls);
 // New effect IDs must never enter the legacy startup field: older firmware
 // rejects the entire settings blob if startupMode exceeds47.
 Mode=48;
 const auto edisonConfig=lampControlRequest(LampControlEndpoint::Config,true,"leds=222&milliamps=500&brightness=100&mode=48&microphoneInstalled=0");
 assert(edisonConfig.status==400&&installed&&Preferences::writes==edisonWrites&&Preferences::storage==edisonStorage);
 assert(!saveLampDefaults()&&Preferences::writes==edisonWrites&&Preferences::storage==edisonStorage&&colorsSaveCalls==edisonColorsCalls);
 assert(lampSettings.startupMode==edisonStartup&&restartAt==edisonRestart);
 // A microphone-free Edison preserves dense IDs through51. Its old audio
 // slots remain explicitly unavailable rather than being remapped or guessed.
 installed=false;
 const auto edison51=lampControlRequest(LampControlEndpoint::Effects,false,"");
 assert(edison51.status==200&&edison51.body.length()<=8192);
 lampServer.arguments.clear();lampServer.invokeHttp("/api/state/current",HTTP_GET);
 assert(lampServer.responseStatus==200&&lampServer.responseBody.length()<=8192);const String edisonCurrent51=lampServer.responseBody;
 config.role=1;
 const auto edisonGrouped=lampControlRequest(LampControlEndpoint::Effects,false,"");assert(edisonGrouped.status==200);
 // Maximum valid factory display/artwork/hardware text must also fit current
 // state without shortening the model or any of the32 saved member IDs.
 installed=true;Mode=47;
 memset(LampModel::model.name,'"',64);LampModel::model.name[64]=0;
 memset(LampModel::model.artwork,'a',32);LampModel::model.artwork[32]=0;
 memset(LampModel::model.hardware,'h',32);LampModel::model.hardware[32]=0;
 assert(LampFactoryDesign::valid(LampModel::model));
 lampServer.arguments.clear();lampServer.invokeHttp("/api/state/current",HTTP_GET);
 assert(lampServer.responseStatus==200&&!lampServer.responseBody.isEmpty()&&lampServer.responseBody.length()<=8192);
 const String edisonMaxModelCurrent=lampServer.responseBody;
 config.role=0;
 assert(Preferences::writes==edisonWrites&&Preferences::storage==edisonStorage&&colorsSaveCalls==edisonColorsCalls);
 if(argc>8){std::ofstream file(argv[8]);file<<"{\"catalog52\":"<<edison52.body<<",\"catalog51\":"<<edison51.body<<",\"catalogGrouped\":"<<edisonGrouped.body
   <<",\"current52\":"<<edisonCurrent<<",\"protectedCurrent52\":"<<edisonProtectedCurrent.body<<",\"current51\":"<<edisonCurrent51
   <<",\"currentGrouped52\":"<<edisonGroupedCurrent<<",\"protectedCurrentGrouped52\":"<<edisonProtectedGroupedCurrent.body
   <<",\"currentMaxModel52\":"<<edisonMaxModelCurrent
   <<",\"fullHttp\":{\"status\":"<<edisonFullStatus<<",\"body\":"<<jsonText(edisonFull)<<"},\"fullProtected\":{\"status\":"<<edisonProtectedFull.status<<",\"body\":"<<jsonText(edisonProtectedFull.body)<<"}"
   <<",\"bytes\":{\"catalog52\":"<<edison52.body.length()<<",\"catalog51\":"<<edison51.body.length()<<",\"current52\":"<<edisonCurrent.length()<<",\"protectedCurrent52\":"<<edisonProtectedCurrent.body.length()<<",\"current51\":"<<edisonCurrent51.length()<<",\"currentGrouped52\":"<<edisonGroupedCurrent.length()<<",\"protectedCurrentGrouped52\":"<<edisonProtectedGroupedCurrent.body.length()<<",\"currentMaxModel52\":"<<edisonMaxModelCurrent.length()<<"}}";}
 std::cout<<"MEASURE Edison catalog52="<<edison52.body.length()<<" catalog51="<<edison51.body.length()<<" current52="<<edisonCurrent.length()<<" protectedCurrent52="<<edisonProtectedCurrent.body.length()<<" current51="<<edisonCurrent51.length()<<" currentGrouped52="<<edisonGroupedCurrent.length()<<" protectedCurrentGrouped52="<<edisonProtectedGroupedCurrent.body.length()<<" currentMaxModel52="<<edisonMaxModelCurrent.length()<<" fullHttpStatus="<<edisonFullStatus<<" fullProtectedStatus="<<edisonProtectedFull.status<<"\n";
 // Sonata appends a dense55-slot table without granting Edison or absent
 // microphone slots. Seed opaque legacy layout first; choosing the style
 // must reinterpret it without rewriting the saved center/path bytes.
 edisonProfile=factoryLocked=false;following=false;config.role=0;installed=enabled=preferenceHealthy=true;
 NUM_LEDS=lampSettings.ledCount=205;Mode=4;Brightness=55;PowerOn=true;lampName="Fixture Sonata";lampToken="fixture-sonata-token";
 strcpy(lampSettings.ssid,"Saved network");
 assert(saveLampGeometry(81,NUM_LEDS)&&saveLampMotionPath(0));
 const auto beforeSonataStyle=Preferences::storage;const auto sonataSettings=lampSettings;const auto beforeSonataMidpoint=lampMidpoint;
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=5").status==200&&lampStyleCode()==5&&lampStyleUsesWholeStrip());
 auto expectedSonataStorage=beforeSonataStyle;expectedSonataStorage["lampStyle"]={5};
 assert(Preferences::storage==expectedSonataStorage&&!memcmp(&lampSettings,&sonataSettings,sizeof(lampSettings)));
 assert(lampMidpoint==beforeSonataMidpoint&&lampMotionPath==0&&lampEffectiveMotionPath()==1);
 const auto sonataWrites=Preferences::writes,sonataColorsCalls=colorsSaveCalls;const auto sonataStorage=Preferences::storage;
 const auto selected55=lampControlRequest(LampControlEndpoint::Preview,true,"mode=55&brightness=77&keepPower=1");
 assert(selected55.status==200&&Mode==55&&Brightness==77&&PowerOn);
 const auto sonataCatalog=lampControlRequest(LampControlEndpoint::Effects,false,"");assert(sonataCatalog.status==200);
 lampServer.arguments.clear();lampServer.invokeHttp("/api/state/current",HTTP_GET);assert(lampServer.responseStatus==200);
 const String sonataCurrent=lampServer.responseBody;
 const auto sonataPrivateCurrent=lampServer.executeControl(LampControlEndpoint::State,false,"view=current",true);assert(sonataPrivateCurrent.status==200);
 installed=false;
 const auto sonataNoAudio=lampControlRequest(LampControlEndpoint::Effects,false,"");assert(sonataNoAudio.status==200&&lampAvailableEffectCount()==55);
 assert(lampControlRequest(LampControlEndpoint::Preview,true,"mode=48&brightness=77&keepPower=1").status==409&&Mode==55);
 for(uint8_t role:{uint8_t(1),uint8_t(2)}){
  config.role=role;following=role==2;
  assert(!setLampControl(55,88,true)&&Mode==55&&Brightness==77);
  const auto rejected=lampControlRequest(LampControlEndpoint::Preview,true,"mode=55&brightness=88&keepPower=1");
  assert(rejected.status==(following?409:400)&&Mode==55&&Brightness==77);
 }
 config.role=0;following=false;
 assert(Preferences::writes==sonataWrites&&Preferences::storage==sonataStorage&&colorsSaveCalls==sonataColorsCalls);
 assert(lampMidpoint==beforeSonataMidpoint&&lampMotionPath==0&&lampEffectiveMotionPath()==1);
 assert(lampControlRequest(LampControlEndpoint::Preview,true,"mode=4&brightness=77&keepPower=1").status==200);
 assert(lampControlRequest(LampControlEndpoint::Style,true,"style=3").status==200&&!lampStyleUsesWholeStrip()&&lampEffectiveMotionPath()==0);
 const auto wrongStyleWrites=Preferences::writes;const auto wrongStyleStorage=Preferences::storage;
 assert(!setLampControl(55,88,true)&&Mode==4&&Brightness==77);
 assert(lampControlRequest(LampControlEndpoint::Preview,true,"mode=55&brightness=88&keepPower=1").status==400&&Mode==4&&Brightness==77);
 assert(Preferences::writes==wrongStyleWrites&&Preferences::storage==wrongStyleStorage);
 if(argc>9){std::ofstream file(argv[9]);file<<"{\"catalog55\":"<<sonataCatalog.body<<",\"catalog55NoAudio\":"<<sonataNoAudio.body
   <<",\"current55\":"<<sonataCurrent<<",\"protectedCurrent55\":"<<sonataPrivateCurrent.body
   <<",\"bytes\":{\"catalog55\":"<<sonataCatalog.body.length()<<",\"catalog55NoAudio\":"<<sonataNoAudio.body.length()<<",\"current55\":"<<sonataCurrent.length()<<",\"protectedCurrent55\":"<<sonataPrivateCurrent.body.length()<<"}}";}
 std::cout<<"MEASURE Sonata catalog55="<<sonataCatalog.body.length()<<" catalog55NoAudio="<<sonataNoAudio.body.length()<<" current55="<<sonataCurrent.length()<<" protectedCurrent55="<<sonataPrivateCurrent.body.length()<<"; actual mode55 preview accepted, wrong-style/group/Edison mode rejected, center/path preserved\n";
 // Exercise the real Power handler through the shared BLE/mesh adapter at
 // the confirmed CoolLamp 2 memory profile, with its VU Meter effect retained.
 config.role=1;Mode=46;Brightness=55;PowerOn=true;installed=true;
 const auto beforePowerWrites=Preferences::writes;
 const auto beforePowerUses=controlUses;
 const auto beforePowerRestart=restartAt;
 fakeFreeHeap=10000;fakeLargestBlock=7668;
 const auto powerDenied=lampControlRequest(LampControlEndpoint::Power,true,"on=0");
 assert(powerDenied.status==503&&powerDenied.body=="Control resources unavailable. This request was not executed.");
 assert(PowerOn&&controlUses==beforePowerUses);
 fakeFreeHeap=16928;
 remoteBusy=true;
 assert(lampControlRequest(LampControlEndpoint::Power,true,"on=0").status==409&&PowerOn&&controlUses==beforePowerUses);
 remoteBusy=false;
 const auto groupOff=lampControlRequest(LampControlEndpoint::Power,true,"on=0");
 assert(groupOff.status==200&&groupOff.body=="Light off."&&!PowerOn&&controlUses==beforePowerUses+1);
 assert(Mode==46&&Brightness==55&&config.role==1&&Preferences::writes==beforePowerWrites&&restartAt==beforePowerRestart);
 std::cout<<"PASS: real HTTP/BLE handlers preserve auth, URI/update/follower guards, strict forms, NVS failures, hardware-only credentials, private snapshot and context cleanup; snapshot bytes="<<snapshot.length()<<" expanded worst-name bytes="<<expandedSnapshot.length()<<"\n";
}
'''
        setup = setup.replace('ATTEMPT_JSON', attempt_json)
        setup = setup.replace('MODEL_JSON',function((ROOT/'LampModel.cpp').read_text(),'void appendJson('))
        setup=setup.replace('SYNC_JSON_SNAPSHOT',function((ROOT/'LampSync.h').read_text(),'struct LampSyncJsonSnapshot '))
        setup = setup.replace('namespace LampUpdateAttempt {', '#define portENTER_CRITICAL(value) ((void)(value))\n#define portEXIT_CRITICAL(value) ((void)(value))\nnamespace LampUpdateAttempt {')
        fixture = setup + current_status + audio_settings + effect_names + sync_json + definitions + '\nvoid registerRoutes(){\n' + routes + '\n}\n' + main
        with tempfile.TemporaryDirectory(prefix='lamp-control-http-') as directory:
            directory = pathlib.Path(directory)
            cpp, binary, snapshot, catalog, expanded, continuation = directory/'test.cpp', directory/'test', directory/'snapshot.json', directory/'catalog.json', directory/'expanded.json', directory/'continuation.json'
            # Keep failure injection test-local: real production handlers and
            # audio helpers still call the typed Preferences API unchanged.
            preferences = (ROOT/'tests/control-stubs/Preferences.h').read_text()
            preferences = preferences.replace('inline static unsigned writes=0;',
                'inline static unsigned writes=0,audioWrites=0,failAudioAfter=0;\n  inline static String failKey="";')
            preferences = preferences.replace('struct Preferences {','struct Preferences {\nprotected:\n uint32_t _handle=0;\npublic:')
            preferences = preferences.replace('  bool begin(',r'''  bool isKey(const char* key){return storage.count(key)!=0;}
  size_t getBytesLength(const char* key){const auto i=storage.find(key);return i==storage.end()?0:i->second.size();}
  size_t getBytes(const char* key,void* output,size_t size){if(getBytesLength(key)!=size)return 0;memcpy(output,storage.at(key).data(),size);return size;}
  bool remove(const char* key){if(failWrites||failKey==key)return false;return storage.erase(key)!=0;}
  bool begin(''')
            preferences = preferences.replace('if(failWrites)return 0;',
                'if(failWrites||failKey==key)return 0;')
            preferences = preferences.replace('const auto* bytes=static_cast<const uint8_t*>(data);',
                'if(!strcmp(key,"audioV2")&&++audioWrites&&failAudioAfter&&audioWrites>failAudioAfter)return 0;\n    const auto* bytes=static_cast<const uint8_t*>(data);')
            (directory/'Preferences.h').write_text(preferences)
            (directory/'nvs.h').write_text(r'''
#pragma once
#include <Preferences.h>
using esp_err_t=int;
constexpr esp_err_t ESP_OK=0,ESP_ERR_NVS_NOT_FOUND=1,ESP_ERR_NVS_INVALID_LENGTH=2;
inline esp_err_t nvs_get_blob(uint32_t,const char* key,void* data,size_t* length){
 const auto found=Preferences::storage.find(key);if(found==Preferences::storage.end())return ESP_ERR_NVS_NOT_FOUND;
 if(!data){*length=found->second.size();return ESP_OK;}
 if(*length<found->second.size())return ESP_ERR_NVS_INVALID_LENGTH;
 *length=found->second.size();memcpy(data,found->second.data(),*length);return ESP_OK;
}
''')
            arduino = (ROOT/'tests/control-stubs/Arduino.h').read_text().replace('[[maybe_unused]] inline struct', 'inline uint32_t fakeFreeHeap=327680,fakeLargestBlock=UINT32_MAX;\n[[maybe_unused]] inline struct')
            arduino = arduino.replace('uint64_t getEfuseMac()', 'uint32_t getFreeHeap(){return fakeFreeHeap;}uint32_t getMinFreeHeap(){return UINT32_MAX;}uint32_t getMaxAllocHeap(){return fakeLargestBlock;}uint64_t getEfuseMac()')
            arduino=arduino.replace('using std::string::string;using std::string::operator=;',r'''using std::string::string;using std::string::operator=;using std::string::operator+=;
  inline static const char* droppedPrefix=nullptr;
  inline static const char* omittedArray=nullptr;
  inline static const String* arrayOwner=nullptr;
  inline static bool arrayArmed=false,omitNext=false,omissionDone=false;
  inline static std::string omittedState;
  String& appendFixture(const std::string& value){
    if(droppedPrefix&&value.rfind(droppedPrefix,0)==0)return *this;
    if(omittedArray){
      if(!omissionDone&&value.find(std::string("\"")+omittedArray+"\":[")!=std::string::npos){arrayArmed=true;arrayOwner=this;}
      else if(arrayOwner==this&&arrayArmed&&value==","){arrayArmed=false;omitNext=true;return *this;}
      else if(arrayOwner==this&&omitNext){omitNext=false;omissionDone=true;return *this;}
    }
    std::string::operator+=(value);
    if(arrayOwner==this&&omissionDone&&value=="]}")omittedState=*this;
    return *this;
  }
  String& operator+=(const std::string& value){return appendFixture(value);}
  String& operator+=(const char* value){return appendFixture(value);}
  String& operator+=(char value){return appendFixture(std::string(1,value));}
''')
            arduino=arduino.replace('bool reserve(size_t size){std::string::reserve(size);return true;}',r'''inline static bool failNextReserve=false;
  inline static size_t reserveFailures=0,reserveCalls=0;
  bool reserve(size_t size){++reserveCalls;if(failNextReserve){failNextReserve=false;++reserveFailures;return false;}std::string::reserve(size);return true;}''')
            arduino=arduino.replace('bool concat(const char* value,size_t size){append(value,size);return true;}',r'''bool concat(const char* value,size_t size){
    if(droppedPrefix&&std::string(value,size).rfind(droppedPrefix,0)==0)return true;
    if(failedConcatLiteral&&std::string(value,size).find(failedConcatLiteral)!=std::string::npos){++concatFailures;return false;}
    append(value,size);return true;}''')
            # Arduino String concatenates integer types as decimal numbers.
            arduino += '\ntemplate<class T,typename std::enable_if<std::is_integral<T>::value&&!std::is_same<T,char>::value,int>::type=0> String operator+(const std::string& value,T number){return String(value+std::to_string(number));}\n'
            (directory/'Arduino.h').write_text(arduino)
            (directory/'WebServer.h').write_text((ROOT/'tests/control-stubs/WebServer.h').read_text())
            # Metrics storage is a platform mock; field definitions and JSON
            # serialization are extracted from the real transport/handlers.
            http_source=(ROOT/'LampHttpServer.h').read_text()
            metrics=http_source[http_source.index('  struct Metrics {'):http_source.index('\nprivate:',http_source.index('  struct Metrics {'))]
            server_stub=(ROOT/'tests/control-stubs/LampHttpServer.h').read_text().replace(' using WebServer::WebServer;',metrics+'\n Metrics measured;const Metrics& metrics()const{return measured;}\n unsigned closeTaskStackMinimumBytes(){return UINT32_MAX;}\n using WebServer::WebServer;')
            (directory/'LampHttpServer.h').write_text(server_stub)
            # Put the local directory before the shared stub directory for both
            # this translation unit and the actual LampStyle implementation.
            cpp.write_text(fixture)
            subprocess.run(['c++', '-std=c++17', '-Wall', '-Wextra', '-Werror', '-Wno-misleading-indentation',
                            '-I'+str(directory), '-I'+str(ROOT/'tests/control-stubs'), '-I'+str(ROOT), *SANITIZERS,
                            '-DARDUINO=1',str(cpp),str(ROOT/'LampStyle.cpp'),str(ROOT/'LampGeometry.cpp'),str(ROOT/'LampUpdatePolicy.cpp'), '-o', str(binary)], check=True)
            diagnostic=ROOT/'.build/experience-complete-diagnostics.json'
            projection=directory/'projection.json'
            edison=directory/'edison.json'
            sonata=directory/'sonata.json'
            subprocess.run([str(binary), str(snapshot), str(catalog), str(expanded),str(ROOT/'.build/experience-complete-state.json'),str(continuation),str(diagnostic),str(projection),str(edison),str(sonata)], check=True)
            legacy,current,private=json.loads(projection.read_text())
            for value in (current,private):
                expected=dict(legacy,stateView=1)
                for field in ('colors','effectOptions'):
                    expected[field]=[entry if index==legacy['mode']-1 else None for index,entry in enumerate(legacy[field])]
                if value is private:expected.pop('token')
                self.assertEqual(value,expected)
            value = json.loads(snapshot.read_text())
            self.assertEqual(value['deviceId'], 'aabbccddeeff')
            self.assertEqual(value['controlVersion'], 1)
            self.assertEqual(value['lampStyle'], {'version': 1, 'code': 3, 'id': 'corkscrew', 'family': 'corkscrew', 'locked': False})
            self.assertEqual(value['startupMode'], 4)
            self.assertEqual(value['startupBrightness'], 88)
            self.assertEqual(len(value['effects']), 47)
            self.assertEqual(len(value['colors']), 47)
            self.assertEqual(len(value['effectOptions']), 47)
            self.assertEqual(len(value['sync']['peers']), 1)
            self.assertEqual(value['sync']['peerNext'], 1)
            self.assertEqual(len(value['sync']['order']), 9)
            self.assertEqual(value['sync']['transport'], 'esp-now')
            self.assertEqual(value['sync']['radio']['security'], 'aes-gcm-128')
            self.assertNotIn('token', value)
            self.assertNotIn('key', value['sync'])
            self.assertNotIn('wifiPassword', value)
            self.assertNotIn('adminPassword', value)
            expanded_value = json.loads(expanded.read_text())
            self.assertEqual(len(expanded_value['sync']['order']), 32)
            self.assertEqual(len(expanded_value['sync']['peers']), 1)
            self.assertEqual(expanded_value['sync']['peerNext'], 1)
            self.assertEqual(expanded_value['sync']['maxMembers'], 32)
            self.assertEqual(expanded_value['sync']['peerTotal'], 31)
            pages = json.loads(continuation.read_text())
            self.assertEqual([page['peerCursor'] for page in pages], [1, 9, 17, 25])
            self.assertEqual([len(page['peers']) for page in pages], [8, 8, 8, 6])
            self.assertEqual([page['peerNext'] for page in pages], [9, 17, 25, 0])
            peer_ids = [peer['id'] for peer in expanded_value['sync']['peers']]
            for page in pages:
                self.assertEqual(page['peerTotal'], 31)
                self.assertEqual(len(page['order']), 32)
                peer_ids.extend(peer['id'] for peer in page['peers'])
            self.assertEqual(peer_ids, [format(i, '012x') for i in range(1, 32)])
            self.assertEqual(len(expanded_value['firmware']['policy']['timezone']), 63)
            self.assertIn('attemptGuard', expanded_value['firmware'])
            self.assertEqual(expanded_value['audio']['maxRenderUs'], 0xffffffff)
            diagnostic_value=json.loads(diagnostic.read_text())
            self.assertEqual(len(diagnostic_value['sync']['order']),32)
            self.assertEqual(len(diagnostic_value['sync']['peers']),8)
            self.assertEqual(diagnostic_value['timing']['maxAnimationFrameGapUs'],0xffffffff)
            self.assertEqual(diagnostic_value['timing']['http']['maxConnectionMs'],0xffffffff)
            self.assertEqual(diagnostic_value['timing']['windows']['current']['observations'],0xffffffff)
            self.assertLessEqual(len(diagnostic.read_bytes()),8192)
            for secret in ('token','ssid','adminPassword','wifiPassword','key'):
                self.assertNotIn('"'+secret+'"',json.dumps(diagnostic_value))
            (ROOT/'.build/experience-state-budget.json').write_text(json.dumps({
                'sourceBackedSerializers': ['sendLampState', 'lampSyncJson', 'lampUpdateJson', 'lampAudioJson',
                                          'lampUpdatePolicyJson', 'LampUpdateAttempt::statusJson', 'updateHttpDiagnostics',
                                          'lampDiagnosticsJson', 'lampRuntimeTimingJson'],
                'controlResponseLimit': 8192, 'directHttpStateBytes': len((ROOT/'.build/experience-complete-state.json').read_bytes()),
                'countedExactStateReservation':True, 'initialReservationFailureBeforeSerialization': True,
                'immutableTypedFirmwareSnapshot':True,
                'boundedNetworkTextCapture':{'capacityBytes':64,'maxAcceptedTextBytes':63,
                    'emptyOversizedEmbeddedNulRejected':True,'failureLeavesCanariesUntouched':True,
                    'ipv6DnsTextPreserved':True,'invalidCaptureReturns503WithoutMutation':True,
                    'addressFormatterUsesFixedPrintDestination':True,'addressFormatterByteCountChecked':True},
                'countedExactDiagnosticReservation':True,'directHttpDiagnosticBytes':len(diagnostic.read_bytes()),
                'appearanceArrayCountsFenced':True,'checkedArrayAppendFailureCases':5,
                'safeReadAdmissionFreeHeapBytes':16316,'safeReadAdmissionLargestBlockBytes':7668,
                'mutationAdmissionFreeHeapBytes':24576,
                'privateStateBytes': len(expanded.read_bytes()), 'baselinePrivateStateBytes': len(snapshot.read_bytes()),
                'statePeerHintLimit': 1, 'dedicatedPeerPageLimit': 8, 'durableOrderPositions': 32,
                'colors': 47, 'effectOptions': 47, 'escapedPeerNameBytes': 48, 'timezoneBytes': 63,
                'continuationCursors': [page['peerCursor'] for page in pages],
                'continuationCounts': [len(page['peers']) for page in pages], 'allPeerIdsOnce': True,
                'hardwareTouched': False,
            }, indent=2))
            entries = json.loads(catalog.read_text())
            self.assertEqual(len(entries), 47)
            self.assertEqual([entry['id'] for entry in entries], list(range(1,48)))
            self.assertEqual(entries[-1]['name'], 'Rainbow Embers')
            self.assertEqual(entries[-1]['category'], 'audio')
            edison_value=json.loads(edison.read_text())
            edison52,edison51=edison_value['catalog52'],edison_value['catalog51']
            self.assertEqual([entry['id'] for entry in edison52],list(range(1,53)))
            self.assertEqual([entry['name'] for entry in edison52[:47]],[entry['name'] for entry in entries])
            self.assertEqual([entry['name'] for entry in edison52[47:]],['Filament','Eureka','Orbit','Induction','Sound Filament'])
            for entry in edison52[47:]:
                self.assertTrue(entry['available'])
                self.assertFalse(entry['startupSupported'])
            self.assertFalse(edison52[-1]['speed'])
            self.assertEqual(edison52[-1]['category'],'audio')
            self.assertEqual([entry['id'] for entry in edison51],list(range(1,52)))
            self.assertTrue(all(entry['available'] for entry in edison51[:38]))
            self.assertTrue(all(not entry['available'] for entry in edison51[38:47]))
            self.assertTrue(all(entry['available'] for entry in edison51[47:]))
            self.assertTrue(all(not entry['available'] for entry in edison_value['catalogGrouped'][47:]))
            for name,count,mode,positions in [('current52',52,52,0),('protectedCurrent52',52,52,0),('current51',51,48,0),('currentGrouped52',52,47,32),('protectedCurrentGrouped52',52,47,32)]:
                state=edison_value[name]
                self.assertEqual((state['stateView'],state['leds'],state['midpoint'],state['mode']),(1,222,81,mode))
                self.assertEqual(state['lampStyle']['code'],4)
                self.assertTrue(state['lampStyle']['locked'])
                self.assertEqual(state['lampStyle']['model'],{'version':1,'id':'edison-v1','displayName':'CoolLamp Edison','artworkFamily':'edison','hardwareRevision':'unspecified','preconfigured':True})
                self.assertEqual(len(state['effects']),count)
                for field in ('colors','effectOptions'):
                    self.assertEqual(len(state[field]),count)
                    self.assertIsNotNone(state[field][mode-1])
                    self.assertTrue(all(entry is None for index,entry in enumerate(state[field]) if index!=mode-1))
                self.assertEqual(len(state['sync']['order']),positions)
            self.assertNotIn('token',edison_value['protectedCurrent52'])
            maximal=edison_value['currentMaxModel52']
            self.assertEqual(maximal['lampStyle']['model']['id'],'edison-v1')
            self.assertEqual(maximal['lampStyle']['model']['displayName'],'"'*64)
            self.assertEqual(maximal['lampStyle']['model']['artworkFamily'],'a'*32)
            self.assertEqual(maximal['lampStyle']['model']['hardwareRevision'],'h'*32)
            self.assertEqual(len(maximal['sync']['order']),32)
            self.assertEqual(len(maximal['colors']),52)
            self.assertEqual(len(maximal['effectOptions']),52)
            for kind in ('fullHttp','fullProtected'):
                response=edison_value[kind]
                if response['status']==200:
                    full=json.loads(response['body'])
                    self.assertEqual(len(full['effects']),52)
                    self.assertEqual(len(full['colors']),52)
                    self.assertEqual(len(full['effectOptions']),52)
                    self.assertLessEqual(len(response['body'].encode('utf8')),8192)
                else:
                    self.assertEqual(response,{'status':503,'body':'State response memory unavailable. Nothing changed.'})
            self.assertTrue(all(0<size<=8192 for size in edison_value['bytes'].values()))
            edison_report=ROOT/'.build/edison-effects/control-http-budget.json'
            edison_report.parent.mkdir(parents=True,exist_ok=True)
            edison_report.write_text(json.dumps({'hostOnly':True,'hardwareTouched':False,
                'productionSerializers':['lampEffectCatalogEntry','sendLampState','LampModel::appendJson','appendLampStyleJson'],
                'bytes':edison_value['bytes'],'fullHttpStatus':edison_value['fullHttp']['status'],
                'fullProtectedStatus':edison_value['fullProtected']['status'],'limitBytes':8192,
                'denseIdsAndLegacyNamesPreserved':True,'newStartupRejectedBeforeWrites':True,
                'catalogReadsDoNotWriteNvs':True,'currentViewHasAll52Positions':True,
                'factoryModel':'edison-v1','ledCount':222,'midpoint':81},indent=2)+'\n')
            sonata_value=json.loads(sonata.read_text())
            catalog55,no_audio=sonata_value['catalog55'],sonata_value['catalog55NoAudio']
            for current_catalog in (catalog55,no_audio):
                self.assertEqual([entry['id'] for entry in current_catalog],list(range(1,56)))
                self.assertEqual([entry['name'] for entry in current_catalog[:52]],[entry['name'] for entry in edison52])
                self.assertEqual([entry['name'] for entry in current_catalog[52:]],['Aria','Duet','Cadenza'])
                self.assertTrue(all(not entry['available'] for entry in current_catalog[47:52]))
                for entry in current_catalog[52:]:
                    self.assertTrue(entry['available'])
                    self.assertTrue(entry['speed'])
                    self.assertFalse(entry['startupSupported'])
            self.assertTrue(all(entry['available'] for entry in catalog55[:47]))
            self.assertTrue(all(entry['available'] for entry in no_audio[:38]))
            self.assertTrue(all(not entry['available'] for entry in no_audio[38:52]))
            for field in ('current55','protectedCurrent55'):
                current=sonata_value[field]
                self.assertEqual((current['mode'],current['brightness'],current['leds'],current['midpoint'],current['motionPath']),(55,77,205,81,1))
                self.assertEqual(current['lampStyle'],{'version':1,'code':5,'id':'sonata','family':'sonata','locked':False})
                self.assertFalse(current['calibration']['centerSupported'])
                self.assertEqual(len(current['effects']),55)
                self.assertEqual(current['effects'][-3:],['Aria','Duet','Cadenza'])
                for appearance in ('colors','effectOptions'):
                    self.assertEqual(len(current[appearance]),55)
                    self.assertTrue(all(entry is None for entry in current[appearance][:54]))
                    self.assertIsNotNone(current[appearance][54])
            self.assertNotIn('token',sonata_value['protectedCurrent55'])
            self.assertTrue(all(0<size<=8192 for size in sonata_value['bytes'].values()))
            sonata_dir=ROOT/'.build/sonata-20261029';sonata_dir.mkdir(parents=True,exist_ok=True)
            (sonata_dir/'control-http-sonata.json').write_text(json.dumps(sonata_value,indent=2)+'\n')
            (sonata_dir/'control-http-sonata-budget.json').write_text(json.dumps({
                'hostOnly':True,'hardwareTouched':False,'fixtureLedCount':205,'physicalLedCountMeasured':False,
                'productionSerializers':['lampEffectCatalogEntry','sendLampState','appendLampStyleJson'],
                'productionMutation':['setLampControl','/api/preview'],
                'bytes':sonata_value['bytes'],'limitBytes':8192,'dense55IdsAndOriginal52NamesPreserved':True,
                'edisonGapsUnavailable':True,'missingMicrophoneGapsUnavailable':True,
                'actualStyle5SavePreservesHardware':True,'centerSupported':False,'effectiveMotionPath':1,
                'storedMidpointAndPathUnchanged':True,'selectedMode55':True,
                'wrongStyleAndGroupSelectionRejectedBeforeWrites':True,'catalogReadsDoNotWriteNvs':True,
                'currentViewHasAll55Positions':True,'privateCurrentOmitsToken':True,
            },indent=2)+'\n')


if __name__ == '__main__':
    unittest.main()
