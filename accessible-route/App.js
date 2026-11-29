import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView, ActivityIndicator,
  StyleSheet, SafeAreaView, StatusBar, Platform, Keyboard,
} from 'react-native';
import MapView, { Polyline, Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import * as Speech from 'expo-speech';
import {
  WORKER_URL, APP_TOKEN, FACTOR, PENALTY_SEC_PER_MARK_PER_10M, APPLY_SLOPE_PENALTY, FLAG_BELOW,
  CALLS_PER_MINUTE, MAX_SAMPLES_PER_ROUTE, MIN_SPACING_M, LANG_ROUTES, LANG_SPEECH,
} from './config';

const BASE = WORKER_URL.trim().replace(/\/+$/, ''); // no trailing slash, so /route never becomes //route

// Voice input needs a native module that Expo Go does not include. In Expo Go this stays null
// and the mic button explains how to get voice input; spoken directions work everywhere.
let SR = null;
try { SR = require('expo-speech-recognition').ExpoSpeechRecognitionModule; } catch (e) { SR = null; }

const NEEDS = [
  { id: 'wheelchair', label: 'Wheelchair' },
  { id: 'walker', label: 'Walker or cane' },
  { id: 'lowvision', label: 'Low vision' },
];

const ARROWS = {
  TURN_LEFT: '↰', TURN_RIGHT: '↱', TURN_SLIGHT_LEFT: '↖', TURN_SLIGHT_RIGHT: '↗',
  TURN_SHARP_LEFT: '↰', TURN_SHARP_RIGHT: '↱', STRAIGHT: '↑', KEEP_LEFT: '↖', KEEP_RIGHT: '↗',
  UTURN_LEFT: '↶', UTURN_RIGHT: '↷', RAMP_LEFT: '↖', RAMP_RIGHT: '↗', MERGE: '↑',
  DESTINATION: '⚑',
};

// ---------- geometry ----------
const toRad = (d) => (d * Math.PI) / 180;
const haversine = (a, b) => {
  const R = 6371000;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const bearing = (a, b) => {
  const dLon = toRad(b.longitude - a.longitude);
  const y = Math.sin(dLon) * Math.cos(toRad(b.latitude));
  const x = Math.cos(toRad(a.latitude)) * Math.sin(toRad(b.latitude)) -
    Math.sin(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
};
function decodePolyline(str) {
  let i = 0, lat = 0, lng = 0;
  const pts = [];
  while (i < str.length) {
    for (const axis of ['lat', 'lng']) {
      let shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 31) << shift; shift += 5; } while (b >= 32);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 'lat') lat += delta; else lng += delta;
    }
    pts.push({ latitude: lat / 1e5, longitude: lng / 1e5 });
  }
  return pts;
}
function sampleRoute(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversine(points[i - 1], points[i]);
  const spacing = Math.max(MIN_SPACING_M, total / MAX_SAMPLES_PER_ROUTE);
  const samples = [];
  let acc = 0, next = spacing / 2;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const d = haversine(a, b);
    if (d === 0) continue;
    while (next <= acc + d) {
      const t = (next - acc) / d;
      samples.push({
        coord: { latitude: a.latitude + (b.latitude - a.latitude) * t, longitude: a.longitude + (b.longitude - a.longitude) * t },
        heading: bearing(a, b),
        length: Math.min(spacing, total - (next - spacing / 2)),
      });
      next += spacing;
    }
    acc += d;
  }
  return samples;
}

// ---------- penalty rule ----------
// Every mark below 10 adds PENALTY_SEC_PER_MARK_PER_10M seconds per 10 m of path the score covers.
const penaltySec = (score, lengthM) => (10 - score) * PENALTY_SEC_PER_MARK_PER_10M * (lengthM / 10);

// ---------- Worker (Google + Groq) ----------
let nextSlot = 0;
async function waitForSlot() {
  const gap = 60000 / CALLS_PER_MINUTE;
  const now = Date.now();
  const mine = Math.max(now, nextSlot);
  nextSlot = mine + gap;
  if (mine > now) await new Promise((r) => setTimeout(r, mine - now));
}
async function callWorker(path, body, limit = true) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (limit) await waitForSlot();
    const headers = { 'content-type': 'application/json' };
    if (APP_TOKEN) headers['x-app-token'] = APP_TOKEN;
    const res = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.status === 429) { // over the limit: pause every queued call, then retry
      const wait = (parseFloat(res.headers.get('retry-after')) || 15) * 1000;
      nextSlot = Math.max(nextSlot, Date.now() + wait);
      continue;
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }
  throw new Error('Rate limit reached. Wait a minute and try again.');
}

const niceManeuver = (m) => (m ? m.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : 'Continue');

async function getRoutes(origin, destination) {
  const data = await callWorker('/route', { origin, destination, lang: LANG_ROUTES }, false);
  return data.routes.map((r) => {
    const points = decodePolyline(r.polyline);
    const steps = (r.steps || [])
      .filter((s) => typeof s.lat === 'number' && typeof s.lng === 'number')
      .map((s) => ({ ...s, text: s.text || niceManeuver(s.maneuver) }));
    const last = points[points.length - 1];
    if (last) steps.push({ text: 'You have arrived at your destination', maneuver: 'DESTINATION', distanceM: 0, lat: last.latitude, lng: last.longitude });
    return {
      summary: r.summary || 'Route',
      baseSec: r.baseSec,
      distanceText: r.distanceText,
      points,
      slope: r.slope,
      steps,
    };
  });
}

const cache = new Map();
async function reviewSpot(sample, need) {
  const { latitude, longitude } = sample.coord;
  const key = `${latitude.toFixed(5)},${longitude.toFixed(5)}|${Math.round(sample.heading / 20)}|${need.id}`;
  if (cache.has(key)) return cache.get(key);
  const out = await callWorker('/review', {
    lat: latitude, lng: longitude, heading: Math.round(sample.heading),
    length: Math.round(sample.length), need: need.id,
  });
  const r = { status: out.status || 'ok', score: Math.max(1, Math.min(10, Number(out.score) || 10)), reason: out.reason || '' };
  cache.set(key, r);
  return r;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

const fmt = (sec) => {
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};
const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const spoken = (s) => (s.distanceM > 0 ? `${s.text}. Then continue for ${Math.round(s.distanceM)} meters.` : s.text);
const cap = (t) => t.trim().replace(/^./, (c) => c.toUpperCase());

// ---------- UI ----------
export default function App() {
  const mapRef = useRef(null);
  const destRef = useRef(null); // lets the Start field's Next key jump to Destination
  const [origin, setOrigin] = useState('');
  const [destination, setDestination] = useState('');
  const [need, setNeed] = useState(NEEDS[0]);
  const [routes, setRoutes] = useState([]);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [tab, setTab] = useState('routes');
  const [stepIdx, setStepIdx] = useState(0);
  const [reading, setReading] = useState(false);
  const [listening, setListening] = useState(false);
  const [heard, setHeard] = useState('');
  const [voiceReplies, setVoiceReplies] = useState(true);

  useEffect(() => { Keyboard.dismiss(); }, []); // never start with the keyboard open

  const patchRoute = (idx, patch) =>
    setRoutes((rs) => rs.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  // ----- speaking -----
  const say = (text, opts = {}) => Speech.speak(text, { language: LANG_SPEECH, rate: 0.95, ...opts });
  const announce = (text) => { if (voiceReplies) { Speech.stop(); say(text); } };

  const sel = routes[selected];
  const steps = sel?.steps || [];

  const focusStep = (i) => {
    setStepIdx(i);
    const st = steps[i];
    if (st) mapRef.current?.animateToRegion({ latitude: st.lat, longitude: st.lng, latitudeDelta: 0.004, longitudeDelta: 0.004 }, 400);
  };
  const speakStep = (i) => {
    if (i < 0 || i >= steps.length) return;
    Speech.stop(); setReading(false);
    focusStep(i);
    say(spoken(steps[i]));
  };
  const readAll = () => {
    if (!steps.length) return;
    Speech.stop(); setReading(true);
    steps.forEach((st, i) => say(spoken(st), {
      onStart: () => focusStep(i),
      onDone: i === steps.length - 1 ? () => setReading(false) : undefined,
      onStopped: () => setReading(false),
    }));
  };
  const stopReading = () => { Speech.stop(); setReading(false); };

  // ----- planning -----
  async function plan(o = origin, d = destination) {
    Keyboard.dismiss();
    if (!o.trim() || !d.trim()) { setError('Enter a start and a destination.'); return; }
    Speech.stop(); setReading(false);
    setBusy(true); setError(''); setRoutes([]); setSelected(0); setTab('routes'); setStepIdx(0);
    try {
      setProgress('Getting routes and slopes…');
      const found = await getRoutes(o, d);

      // Rule: walking time of an allowed route <= FACTOR * walking time of the plain fastest route.
      const fastestSec = Math.min(...found.map((r) => r.baseSec));
      const initial = found.map((r) => {
        let state = 'eligible';
        if (r.slope.discard) state = 'steep';
        else if (r.baseSec > FACTOR * fastestSec) state = 'long';
        const slopeSec = APPLY_SLOPE_PENALTY
          ? r.slope.segments.reduce((a, g) => a + penaltySec(g.score, g.length), 0) : 0;
        return { ...r, state, reviews: [], aiSec: 0, slopeSec, done: state !== 'eligible' };
      });
      setRoutes(initial);

      const eligible = initial.map((r, i) => i).filter((i) => initial[i].state === 'eligible');
      if (!eligible.length) {
        setError('Every route is too steep for safe travel.');
        announce('Every route is too steep for safe travel.');
        setProgress(''); setBusy(false); return;
      }
      const first = eligible.reduce((b, i) => (initial[i].baseSec < initial[b].baseSec ? i : b), eligible[0]);
      setSelected(first);
      mapRef.current?.fitToCoordinates(found[first].points, { edgePadding: { top: 60, right: 40, bottom: 60, left: 40 }, animated: true });

      // Only routes that passed the slope and detour rules use AI calls.
      const aiLocal = {};
      for (let n = 0; n < eligible.length; n++) {
        const ri = eligible[n];
        const samples = sampleRoute(found[ri].points);
        const reviews = new Array(samples.length);
        let done = 0;
        await pool(samples, 4, async (s, k) => {
          try { reviews[k] = { ...(await reviewSpot(s, need)), coord: s.coord, length: s.length }; }
          catch (e) { reviews[k] = { status: 'error', score: 10, reason: e.message, coord: s.coord, length: s.length }; }
          done++;
          setProgress(`Route ${n + 1} of ${eligible.length}: checking street views ${done}/${samples.length}`);
          const got = reviews.filter(Boolean);
          aiLocal[ri] = got.reduce((a, r) => a + penaltySec(r.score, r.length), 0);
          patchRoute(ri, { reviews: got, aiSec: aiLocal[ri] });
        });
        patchRoute(ri, { done: true });
      }
      setProgress('');

      // Pick the winner, show its directions, and say so.
      const total = (ri) => initial[ri].baseSec + (aiLocal[ri] || 0) + initial[ri].slopeSec;
      const best = eligible.reduce((b, i) => (total(i) < total(b) ? i : b), eligible[0]);
      setSelected(best);
      setTab('steps');
      announce(`Fastest accessible route found. About ${fmt(total(best))}, with ${Math.max(0, initial[best].steps.length - 1)} steps. Say read all to hear the directions.`);
    } catch (e) { setError(e.message); setProgress(''); }
    setBusy(false);
  }

  // ----- voice input -----
  const ctx = useRef({});
  ctx.current = { origin, destination, steps, stepIdx, busy };
  const voiceHandler = useRef(null);

  function handleVoice(text) {
    const t = text.toLowerCase().trim().replace(/[.,!?]+$/, '');
    const c = ctx.current;
    if (c.steps.length) {
      if (/^(next|continue|go on)/.test(t)) return speakStep(Math.min(c.stepIdx + 1, c.steps.length - 1));
      if (/^(previous|back|go back)/.test(t)) return speakStep(Math.max(c.stepIdx - 1, 0));
      if (/^(repeat|again|say again)/.test(t)) return speakStep(c.stepIdx);
      if (/^(read all|read directions|start|read it)/.test(t)) return readAll();
      if (/^(stop|quiet|cancel|silence)/.test(t)) return stopReading();
    }
    const both = text.match(/^(?:from\s+)?(.+?)\s+to\s+(.+)$/i);
    if (both) {
      const o = cap(both[1]), d = cap(both[2]);
      setOrigin(o); setDestination(d);
      return plan(o, d);
    }
    const dest = text.match(/^(?:go to|navigate to|take me to|route to|to)\s+(.+)$/i);
    const d = cap(dest ? dest[1] : text);
    setDestination(d);
    if (c.origin.trim()) return plan(c.origin, d);
    say('Destination set. Now say where you are starting from, for example, from Syntagma Square to the Acropolis.');
  }
  voiceHandler.current = handleVoice;

  async function listen() {
    Keyboard.dismiss();
    if (!SR) {
      setError('Voice input needs a development build, not Expo Go. For now tap a text box and use the microphone key on your keyboard. Spoken directions work in Expo Go.');
      return;
    }
    try {
      const perm = await SR.requestPermissionsAsync();
      if (!perm.granted) { setError('Microphone and speech permission are needed for voice input.'); return; }
      Speech.stop(); setReading(false);
      setError(''); setHeard(''); setListening(true);
      const subs = [];
      let finished = false;
      const finish = () => { if (finished) return; finished = true; subs.forEach((s) => s.remove()); setListening(false); };
      subs.push(SR.addListener('result', (e) => {
        const t = e.results?.[0]?.transcript || '';
        setHeard(t);
        if (e.isFinal && t) { finish(); voiceHandler.current(t); }
      }));
      subs.push(SR.addListener('error', (e) => { finish(); setError(`Voice input error: ${e.message || e.error}`); }));
      subs.push(SR.addListener('end', finish));
      SR.start({ lang: LANG_SPEECH, interimResults: true });
    } catch (e) { setListening(false); setError(e.message); }
  }

  // ----- derived -----
  const totalSec = (r) => r.baseSec + r.aiSec + r.slopeSec;
  const eligibleIdx = routes.map((r, i) => i).filter((i) => routes[i].state === 'eligible');
  const best = eligibleIdx.length && eligibleIdx.every((i) => routes[i].done)
    ? eligibleIdx.reduce((b, i) => (totalSec(routes[i]) < totalSec(routes[b]) ? i : b), eligibleIdx[0]) : -1;
  const avgScore = (r) => {
    const ok = r.reviews.filter((x) => x.status === 'ok');
    return ok.length ? (ok.reduce((a, x) => a + x.score, 0) / ok.length).toFixed(1) : null;
  };

  return (
    <SafeAreaView style={s.root}>
      <StatusBar barStyle="dark-content" />
      <View style={s.panel}>
        <TextInput style={s.input} placeholder="Start" placeholderTextColor="#5B6B7C" value={origin} onChangeText={setOrigin}
          returnKeyType="next" blurOnSubmit={false} onSubmitEditing={() => destRef.current?.focus()} accessibilityLabel="Start" />
        <TextInput ref={destRef} style={s.input} placeholder="Destination" placeholderTextColor="#5B6B7C" value={destination} onChangeText={setDestination}
          returnKeyType="search" onSubmitEditing={() => plan()} accessibilityLabel="Destination" />
        <View style={s.chips}>
          {NEEDS.map((n) => (
            <TouchableOpacity key={n.id} onPress={() => setNeed(n)} style={[s.chip, need.id === n.id && s.chipOn]} accessibilityRole="button" accessibilityState={{ selected: need.id === n.id }}>
              <Text style={[s.chipText, need.id === n.id && s.chipTextOn]}>{n.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={s.row}>
          <TouchableOpacity style={[s.go, { flex: 1 }, busy && { opacity: 0.6 }]} onPress={() => plan()} disabled={busy} accessibilityRole="button">
            <Text style={s.goText}>{busy ? 'Reviewing routes…' : 'Find accessible route'}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.mic, listening && s.micOn]} onPress={listen} accessibilityRole="button" accessibilityLabel={listening ? 'Listening' : 'Speak a command'}>
            <Text style={s.micText}>{listening ? '●' : '🎤'}</Text>
          </TouchableOpacity>
        </View>
        {!!heard && listening && <Text style={s.note}>Heard: {heard}</Text>}
        {!!progress && <View style={s.row}><ActivityIndicator color="#1D4ED8" /><Text style={s.note}>  {progress}</Text></View>}
        {!!error && <Text style={s.error}>{error}</Text>}
      </View>

      <MapView ref={mapRef} style={{ flex: 1 }} provider={Platform.OS === 'android' ? PROVIDER_GOOGLE : undefined}
        onPress={() => Keyboard.dismiss()} onPanDrag={() => Keyboard.dismiss()}
        initialRegion={{ latitude: 37.98, longitude: 23.72, latitudeDelta: 0.1, longitudeDelta: 0.1 }}>
        {routes.map((r, i) => i !== selected && (
          <Polyline key={i} coordinates={r.points} strokeColor={r.state === 'eligible' ? '#94A3B8' : '#E2E8F0'} strokeWidth={4} tappable onPress={() => setSelected(i)} />
        ))}
        {sel && <Polyline coordinates={sel.points} strokeColor={sel.state === 'eligible' ? '#1D4ED8' : '#64748B'} strokeWidth={7} />}
        {sel && sel.reviews.filter((r) => r.status === 'ok' && r.score < FLAG_BELOW).map((r, i) => (
          <Marker key={`a${i}`} coordinate={r.coord} pinColor="#B91C1C" title={`Accessibility ${r.score}/10`} description={r.reason} />
        ))}
        {sel && sel.slope.segments.filter((g) => g.score < FLAG_BELOW).map((g, i) => (
          <Marker key={`s${i}`} coordinate={{ latitude: g.lat, longitude: g.lng }} pinColor="#EA580C" title={`Slope ${Math.abs(g.deg)}° ${g.deg > 0 ? 'uphill' : 'downhill'}`} description={`Slope score ${g.score}/10`} />
        ))}
        {tab === 'steps' && steps[stepIdx] && (
          <Marker coordinate={{ latitude: steps[stepIdx].lat, longitude: steps[stepIdx].lng }} pinColor="#1D4ED8" title={`Step ${stepIdx + 1}`} description={steps[stepIdx].text} />
        )}
      </MapView>

      {routes.length > 0 && (
        <View style={s.sheetWrap}>
          <View style={s.tabs}>
            <TouchableOpacity style={[s.tab, tab === 'routes' && s.tabOn]} onPress={() => setTab('routes')} accessibilityRole="tab" accessibilityState={{ selected: tab === 'routes' }}>
              <Text style={[s.tabText, tab === 'routes' && s.tabTextOn]}>Routes</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[s.tab, tab === 'steps' && s.tabOn]} onPress={() => setTab('steps')} accessibilityRole="tab" accessibilityState={{ selected: tab === 'steps' }}>
              <Text style={[s.tabText, tab === 'steps' && s.tabTextOn]}>Directions ({Math.max(0, steps.length - 1)})</Text>
            </TouchableOpacity>
            <TouchableOpacity style={s.tab} onPress={() => { Speech.stop(); setVoiceReplies((v) => !v); }} accessibilityRole="button" accessibilityLabel="Toggle spoken replies">
              <Text style={s.tabText}>Voice {voiceReplies ? 'on' : 'off'}</Text>
            </TouchableOpacity>
          </View>

          {tab === 'routes' ? (
            <ScrollView style={s.sheet} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 12 }}>
              {routes.map((r, i) => {
                const ok = r.state === 'eligible';
                const avg = avgScore(r);
                return (
                  <TouchableOpacity key={i} onPress={() => setSelected(i)} style={[s.card, selected === i && s.cardOn, !ok && { opacity: 0.6 }]} accessibilityRole="button">
                    {ok ? (
                      <View style={s.row}>
                        <Text style={s.time}>{fmt(totalSec(r))}</Text>
                        {best === i && <Text style={s.badge}>  Fastest accessible</Text>}
                      </View>
                    ) : (
                      <Text style={s.skip}>{r.state === 'steep' ? `Discarded: too steep (up to ${r.slope.maxDeg}°)` : `Skipped: more than ${FACTOR}× the fastest walking time`}</Text>
                    )}
                    <Text style={s.meta}>Via {r.summary}, {r.distanceText}. Walking time {fmt(r.baseSec)}</Text>
                    <Text style={s.meta}>Slope: steepest {r.slope.maxDeg}°, worst score {r.slope.worst}/10{r.slope.error ? ' (elevation unavailable)' : ''}{ok && r.slopeSec ? `, +${fmt(r.slopeSec)}` : ''}</Text>
                    {ok && (
                      <Text style={[s.meta, { color: r.aiSec ? '#B91C1C' : '#15803D' }]}>
                        {r.done ? `Street view score ${avg ?? 'n/a'}/10${r.aiSec ? `, +${fmt(r.aiSec)}` : ', no penalty'}` : 'Checking…'}
                      </Text>
                    )}
                  </TouchableOpacity>
                );
              })}
              {sel && sel.reviews.filter((r) => r.status === 'error' || (r.status === 'ok' && r.score < FLAG_BELOW)).map((r, i) => (
                <Text key={i} style={s.issue}>{r.status === 'error' ? 'Check failed: ' : `Score ${r.score}/10: `}{r.reason}</Text>
              ))}
            </ScrollView>
          ) : (
            <View style={s.sheet}>
              <View style={[s.row, { padding: 10 }]}>
                <TouchableOpacity style={s.ctl} onPress={() => speakStep(stepIdx - 1)} accessibilityRole="button" accessibilityLabel="Previous step"><Text style={s.ctlText}>◀ Back</Text></TouchableOpacity>
                <TouchableOpacity style={s.ctl} onPress={() => speakStep(stepIdx)} accessibilityRole="button" accessibilityLabel="Repeat step"><Text style={s.ctlText}>Repeat</Text></TouchableOpacity>
                <TouchableOpacity style={s.ctl} onPress={() => speakStep(stepIdx + 1)} accessibilityRole="button" accessibilityLabel="Next step"><Text style={s.ctlText}>Next ▶</Text></TouchableOpacity>
                <TouchableOpacity style={[s.ctl, s.ctlMain]} onPress={reading ? stopReading : readAll} accessibilityRole="button" accessibilityLabel={reading ? 'Stop reading' : 'Read all directions'}>
                  <Text style={[s.ctlText, { color: '#fff' }]}>{reading ? 'Stop' : 'Read all'}</Text>
                </TouchableOpacity>
              </View>
              <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12 }}>
                {steps.map((st, i) => (
                  <TouchableOpacity key={i} onPress={() => speakStep(i)} style={[s.step, stepIdx === i && s.stepOn]} accessibilityRole="button" accessibilityLabel={`Step ${i + 1}. ${spoken(st)}`}>
                    <Text style={s.arrow}>{ARROWS[st.maneuver] || '↑'}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={s.stepText}>{st.text}</Text>
                      {st.distanceM > 0 && <Text style={s.meta}>{fmtDist(st.distanceM)}</Text>}
                    </View>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>
          )}
        </View>
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },
  panel: { padding: 12, backgroundColor: '#fff', borderBottomWidth: 1, borderColor: '#D7DEE6' },
  input: { minHeight: 48, borderWidth: 1.5, borderColor: '#0F1F33', borderRadius: 8, paddingHorizontal: 12, fontSize: 17, color: '#0F1F33', marginBottom: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 8 },
  chip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 22, borderWidth: 1.5, borderColor: '#0F1F33', marginRight: 8, marginBottom: 6 },
  chipOn: { backgroundColor: '#0F1F33' },
  chipText: { fontSize: 15, color: '#0F1F33', fontWeight: '600' },
  chipTextOn: { color: '#fff' },
  go: { minHeight: 52, borderRadius: 8, backgroundColor: '#1D4ED8', alignItems: 'center', justifyContent: 'center' },
  goText: { color: '#fff', fontSize: 17, fontWeight: '700' },
  mic: { width: 52, height: 52, borderRadius: 26, marginLeft: 8, borderWidth: 1.5, borderColor: '#0F1F33', alignItems: 'center', justifyContent: 'center' },
  micOn: { backgroundColor: '#B91C1C', borderColor: '#B91C1C' },
  micText: { fontSize: 22, color: '#0F1F33' },
  row: { flexDirection: 'row', alignItems: 'center' },
  note: { color: '#0F1F33', fontSize: 14, flexShrink: 1, marginTop: 4 },
  error: { color: '#B91C1C', fontSize: 15, marginTop: 8 },
  sheetWrap: { maxHeight: '45%', backgroundColor: '#fff', borderTopWidth: 1, borderColor: '#D7DEE6' },
  tabs: { flexDirection: 'row', borderBottomWidth: 1, borderColor: '#D7DEE6' },
  tab: { flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderBottomWidth: 3, borderColor: 'transparent' },
  tabOn: { borderColor: '#1D4ED8' },
  tabText: { fontSize: 15, fontWeight: '600', color: '#334155' },
  tabTextOn: { color: '#1D4ED8' },
  sheet: { backgroundColor: '#fff' },
  card: { padding: 12, borderRadius: 10, borderWidth: 1.5, borderColor: '#D7DEE6', marginBottom: 8 },
  cardOn: { borderColor: '#1D4ED8', backgroundColor: '#EEF4FF' },
  time: { fontSize: 22, fontWeight: '800', color: '#0F1F33' },
  badge: { fontSize: 14, fontWeight: '700', color: '#15803D' },
  skip: { fontSize: 16, fontWeight: '700', color: '#B91C1C' },
  meta: { fontSize: 14, color: '#334155', marginTop: 2 },
  issue: { fontSize: 14, color: '#0F1F33', marginTop: 4, paddingHorizontal: 4 },
  ctl: { flex: 1, minHeight: 44, borderRadius: 8, borderWidth: 1.5, borderColor: '#0F1F33', alignItems: 'center', justifyContent: 'center', marginRight: 6 },
  ctlMain: { backgroundColor: '#1D4ED8', borderColor: '#1D4ED8', marginRight: 0 },
  ctlText: { fontSize: 14, fontWeight: '700', color: '#0F1F33' },
  step: { flexDirection: 'row', alignItems: 'center', padding: 12, borderRadius: 10, borderWidth: 1.5, borderColor: '#D7DEE6', marginBottom: 8 },
  stepOn: { borderColor: '#1D4ED8', backgroundColor: '#EEF4FF' },
  arrow: { fontSize: 28, width: 40, color: '#1D4ED8', fontWeight: '800' },
  stepText: { fontSize: 16, color: '#0F1F33', fontWeight: '600' },
});